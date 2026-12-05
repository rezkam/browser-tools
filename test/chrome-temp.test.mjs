import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserToolsChromeBin } from '../scripts/browser-control.mjs';
import { startSession, stopSession } from '../scripts/session.mjs';
import { chromeScratchPath, createChromeManager } from '../scripts/supervisor-chrome.mjs';
import { supervisorRequest, supervisorSocketPath } from '../scripts/supervisor-ipc.mjs';
import { openLaunchJournal } from '../scripts/supervisor-journal.mjs';
import { launchMarker } from '../scripts/supervisor-process.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { guardBrowserProcesses } from './helpers/browser-reaper.mjs';

const linux = process.platform === 'linux';
const tempPath = chromeScratchPath;

test('Linux scratch paths fit the Chromium singleton socket and preserve the launch ID', () => {
  const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const scratch = chromeScratchPath(id, 4_294_967_294);
  assert.equal(Buffer.from(scratch.split('/').at(-1), 'base64url').toString('hex'), id.replaceAll('-', ''));
  const socket = join(scratch, '.org.chromium.Chromium.XXXXXX', 'SingletonSocket');
  assert(Buffer.byteLength(socket) < 108, 'leave room for the NUL in Linux sockaddr_un.sun_path');
});

test('supervisor recovery cleans journaled dead-launch scratch without sweeping unrelated paths', { skip: !linux }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-temp-recovery-')));
  supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
  const id = randomUUID();
  const tempDir = tempPath(id);
  const unrelated = tempPath(randomUUID());
  const profile = join(root, 'supervisor', 'fresh', id);
  const supervisor = createSupervisor();
  let manager;
  try {
    const journal = await openLaunchJournal(root);
    try {
      journal.intent({ id, port: 29229, tempDir, userDataDir: profile, marker: launchMarker(id) });
      mkdirSync(profile, { recursive: true, mode: 0o700 });
      mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      mkdirSync(unrelated, { mode: 0o700 });
      writeFileSync(join(unrelated, 'keep'), 'unrelated');
    } finally { journal.close(); }
    manager = await createChromeManager({ root, supervisor });
    assert.deepEqual(supervisor.status(), []);
    assert(!existsSync(tempDir));
    assert(!existsSync(profile));
    assert(existsSync(join(unrelated, 'keep')));
    const journalAfterRecovery = await openLaunchJournal(root);
    try { assert.deepEqual(journalAfterRecovery.list(), []); }
    finally { journalAfterRecovery.close(); }
  } finally {
    await supervisor.shutdown();
    await manager?.close();
    for (const path of [tempDir, unrelated, root]) rmSync(path, { force: true, recursive: true });
  }
});

test('recovery validates later journal entries before deleting an earlier dead launch', { skip: !linux }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-recovery-preflight-')));
  const supervisor = createSupervisor();
  supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
  const records = [29229, 29230].map((port) => {
    const id = randomUUID();
    return { id, port, userDataDir: join(root, 'supervisor', 'fresh', id), tempDir: tempPath(id), marker: launchMarker(id) };
  });
  const [dead, invalid] = records;
  let journal;
  let manager;
  try {
    journal = await openLaunchJournal(root);
    for (const record of records) {
      mkdirSync(record.userDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(record.tempDir, { recursive: true, mode: 0o700 });
      journal.intent(record === invalid ? { ...record, marker: 'invalid' } : record);
    }
    await assert.rejects(createChromeManager({ root, supervisor }), new RegExp(`Cannot safely recover Chrome launch ${invalid.id}`));
    assert.deepEqual(supervisor.status(), []);
    assert.deepEqual(journal.list().map(({ id }) => id), [dead.id, invalid.id]);
    for (const { userDataDir, tempDir } of records) assert(existsSync(userDataDir) && existsSync(tempDir));
    journal.remove(invalid.id);
    manager = await createChromeManager({ root, supervisor });
    assert(!existsSync(dead.userDataDir));
    assert(!existsSync(dead.tempDir));
    assert(existsSync(invalid.userDataDir) && existsSync(invalid.tempDir));
    assert.deepEqual(journal.list(), []);
  } finally {
    await supervisor.shutdown();
    await manager?.close();
    journal?.close();
    for (const path of [root, ...records.map(({ tempDir }) => tempDir)]) rmSync(path, { force: true, recursive: true });
  }
});

test('supervised Chrome has a short private Linux scratch directory that disappears on stop', {
  skip: !linux || !existsSync(browserToolsChromeBin()), timeout: 45_000,
}, async (t) => {
  const root = realpathSync(mkdtempSync(join(homedir(), 'bt-temp-stop-')));
  guardBrowserProcesses(t, root);
  const previous = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = root;
  const socket = supervisorSocketPath();
  let started;
  try {
    started = await startSession({ headless: true });
    const journal = await openLaunchJournal(root);
    let recorded;
    try { [recorded] = journal.list(); }
    finally { journal.close(); }
    assert.equal(recorded.id, started.browserId);
    assert.equal(recorded.tempDir, tempPath(started.browserId));
    assert(Buffer.byteLength(join(recorded.tempDir, '.org.chromium.Chromium.XXXXXX', 'SingletonSocket')) < 108);
    assert.equal(statSync(recorded.tempDir).mode & 0o777, 0o700);
    await stopSession(started.id);
    assert(!existsSync(recorded.tempDir));
    assert(!existsSync(started.userDataDir));
    started = undefined;
  } finally {
    try {
      if (started) await stopSession(started.id);
      await supervisorRequest(socket, 'daemon.stop').catch((error) => { if (error.code !== 'ENOENT') throw error; });
      rmSync(root, { force: true, recursive: true });
    } finally {
      if (previous === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
      else process.env.BROWSER_TOOLS_CACHE_DIR = previous;
    }
  }
});
