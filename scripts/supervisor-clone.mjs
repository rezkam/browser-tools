import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export const cloneStamp = '.browser-tools-clone';

function swapPaths({ id, userDataDir }) {
  return { staged: `${userDataDir}.stage-${id}`, previous: `${userDataDir}.previous-${id}` };
}

function directoryExists(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error(`Not a private clone directory: ${path}`);
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Called only for a journaled launch after validating its paths and confirming
// that no Chrome is using the profile. The journal must outlive the swap.
export function recoverCloneSwap(record) {
  const { staged, previous } = swapPaths(record);
  if (directoryExists(previous)) {
    if (directoryExists(record.userDataDir)) rmSync(previous, { recursive: true });
    else renameSync(previous, record.userDataDir);
  }
  if (directoryExists(staged)) rmSync(staged, { recursive: true });
}

export function replaceClone(record, copy) {
  const { staged, previous } = swapPaths(record);
  if (directoryExists(staged) || directoryExists(previous)) throw new Error('Pending clone replacement');
  const hasPrevious = directoryExists(record.userDataDir);
  try {
    copy(staged);
    if (!directoryExists(staged)) throw new Error('Clone copy did not create its staging directory');
    writeFileSync(`${staged}/${cloneStamp}`, '', { flag: 'wx', mode: 0o600 });
    if (hasPrevious) renameSync(record.userDataDir, previous);
    renameSync(staged, record.userDataDir);
  } catch (error) {
    try { recoverCloneSwap(record); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Clone replacement and recovery failed'); }
    throw error;
  }
  recoverCloneSwap(record);
}

export function cloneIsStamped(path) {
  if (!directoryExists(path)) return false;
  try { return lstatSync(`${path}/${cloneStamp}`).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
