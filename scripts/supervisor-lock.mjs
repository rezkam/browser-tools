// An SQLite write transaction is an OS-backed lock released even on SIGKILL.
// This database stores no application state. Never unlink it: that would split the lock.
export async function trySupervisorLock(path) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
    return () => db.close();
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) return null;
    throw error;
  }
}
