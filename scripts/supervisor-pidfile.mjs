import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { inspectProcess } from './supervisor-process.mjs';

export function supervisorPidPath(socket) {
  return `${socket.replace(/-v\d+\.sock$/, '')}.daemon.pid`;
}

function readOwner(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) {
      throw new Error(`Not a private supervisor PID file: ${path}`);
    }
    let owner;
    try { owner = JSON.parse(readFileSync(fd, 'utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { stat, owner };
  } finally { closeSync(fd); }
}

function mayBeAlive({ owner } = {}) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 1 || typeof owner.startIdentity !== 'string' || !owner.startIdentity) return false;
  const current = inspectProcess(owner.pid);
  return current !== null && (!current.startIdentity || current.startIdentity === owner.startIdentity);
}

export function hasSupervisorPidFile(socket) {
  return readOwner(supervisorPidPath(socket)) !== null;
}

export function supervisorOwnerMayBeAlive(socket) {
  const entry = readOwner(supervisorPidPath(socket));
  return Boolean(entry && mayBeAlive(entry));
}

function unlinkIfSame(path, expected) {
  let actual;
  try { actual = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error(`Supervisor PID file changed: ${path}`);
  unlinkSync(path);
}

// The caller holds the state-root ownership lock until release. That serializes
// stale-file replacement and also covers a crash between exclusive creation and
// writing the identity: an incomplete record cannot be a running daemon.
export function claimSupervisorPidFile(socket) {
  const path = supervisorPidPath(socket);
  const previous = readOwner(path);
  if (previous && mayBeAlive(previous)) return null;
  if (previous) unlinkIfSame(path, previous.stat);
  const own = inspectProcess(process.pid);
  if (!own?.startIdentity) throw new Error('Cannot verify supervisor process start identity');
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, `${JSON.stringify({ pid: own.pid, startIdentity: own.startIdentity })}\n`); }
  catch (error) { closeSync(fd); throw error; }
  const stat = fstatSync(fd);
  return () => {
    try { unlinkIfSame(path, stat); }
    finally { closeSync(fd); }
  };
}
