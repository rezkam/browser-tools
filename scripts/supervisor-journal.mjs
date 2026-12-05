import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// One supervisor holds the state-root ownership lock before opening this journal.
export async function openLaunchJournal(root) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(root, { mode: 0o700, recursive: true });
  const dir = join(root, 'supervisor');
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Journal directory is not private');
  const path = join(dir, 'launches.sqlite');
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(`PRAGMA synchronous = EXTRA;
      CREATE TABLE IF NOT EXISTS launches (
        id TEXT PRIMARY KEY NOT NULL,
        port INTEGER UNIQUE NOT NULL,
        intent TEXT NOT NULL,
        pid INTEGER,
        start_identity TEXT,
        CHECK ((pid IS NULL) = (start_identity IS NULL))
      ) STRICT;`);
    const put = db.prepare('INSERT INTO launches (id, port, intent) VALUES (?, ?, ?)');
    const mark = db.prepare('UPDATE launches SET pid = ?, start_identity = ? WHERE id = ? AND pid IS NULL');
    const list = db.prepare('SELECT intent, pid, start_identity AS startIdentity FROM launches ORDER BY rowid');
    const remove = db.prepare('DELETE FROM launches WHERE id = ?');
    const stopping = db.prepare("UPDATE launches SET intent = CASE WHEN ? THEN json_set(intent, '$.stopping', json('true'), '$.clean', json('true')) ELSE json_set(intent, '$.stopping', json('true')) END WHERE id = ?");
    return {
      intent(record) {
        if (typeof record.id !== 'string' || !record.id || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) {
          throw new TypeError('Invalid launch intent');
        }
        if (typeof record.userDataDir !== 'string' || !record.userDataDir.startsWith('/')) throw new TypeError('Invalid launch directory');
        put.run(record.id, record.port, JSON.stringify(record));
      },
      started(id, { pid, startIdentity }) {
        if (!Number.isSafeInteger(pid) || pid <= 1 || typeof startIdentity !== 'string' || !startIdentity) throw new TypeError('Invalid process identity');
        if (mark.run(pid, startIdentity, id).changes !== 1) throw new Error('No pending launch for this process');
      },
      list: () => list.all().map(({ intent, ...identity }) => ({ ...JSON.parse(intent), ...identity })),
      markStoppingAll(ids, { clean = false } = {}) {
        if (!ids.length) return;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const id of ids) {
            if (stopping.run(Number(clean), id).changes !== 1) throw new Error('No journaled launch to stop');
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      remove: (id) => remove.run(id),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Only a unique exact launch match may complete a journal intent that has no PID yet.
// A recorded PID is never replaced with a different process, even if its arguments match.
export function matchJournaledLaunch(record, processes, matchesLaunch, usesProfile = () => false) {
  if (record.pid !== null) {
    const current = processes.find(({ pid }) => pid === record.pid);
    if (!current || (current.startIdentity && current.startIdentity !== record.startIdentity)) {
      return { phase: processes.some((candidate) => usesProfile(record, candidate)) ? 'unverified' : 'exited' };
    }
    if (!current.startIdentity) return { phase: 'unverified' };
    return matchesLaunch(record, current) ? { phase: 'running', process: current } : { phase: 'unverified' };
  }
  const matches = processes.filter((candidate) => matchesLaunch(record, candidate));
  if (matches.length === 0) {
    return { phase: processes.some((candidate) => usesProfile(record, candidate)) ? 'unverified' : 'absent' };
  }
  if (matches.length !== 1 || !matches[0].startIdentity) return { phase: 'unverified' };
  return { phase: 'running', process: matches[0] };
}
