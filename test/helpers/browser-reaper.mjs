// Guarantees that a test leaves no supervisor daemon or Chrome behind, whether
// it passed, failed, timed out or the test process is exiting. The test's own
// graceful teardown runs first; anything still alive after a short grace
// period is killed and reported as a leak.
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';
import { supervisorPidPath } from '../../scripts/supervisor-pidfile.mjs';
import { inspectProcess, processSnapshot } from '../../scripts/supervisor-process.mjs';

const linux = process.platform === 'linux';
const cacheVariable = 'BROWSER_TOOLS_CACHE_DIR=';
const guarded = new Set();

function pathForms(path) {
  const raw = resolve(path);
  try { return [...new Set([raw, realpathSync(raw)])]; } catch { return [raw]; }
}

function ownLineage(rows) {
  const parents = new Map(rows.map((row) => [row.pid, row.parentPid]));
  const lineage = new Set();
  for (let pid = process.pid; pid > 1 && !lineage.has(pid); pid = parents.get(pid)) lineage.add(pid);
  return lineage;
}

function cacheDirUnder(pid, prefixes) {
  let environment;
  try { environment = readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { return false; }
  const entry = environment.split('\0').find((line) => line.startsWith(cacheVariable));
  if (!entry) return false;
  const value = resolve(entry.slice(cacheVariable.length));
  return prefixes.some((prefix) => value === prefix || value.startsWith(prefix + sep));
}

function liveDaemon(socket) {
  let owner;
  try { owner = JSON.parse(readFileSync(supervisorPidPath(socket), 'utf8')); } catch { return null; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 1) return null;
  const current = inspectProcess(owner.pid);
  if (!current || (current.startIdentity && current.startIdentity !== owner.startIdentity)) return null;
  return /\bdaemon run\b/.test(current.command) ? current : null;
}

function survivors(entry) {
  const rows = processSnapshot();
  const lineage = ownLineage(rows);
  const found = new Map();
  for (const row of rows) {
    if (lineage.has(row.pid)) continue;
    if (entry.prefixes.some((prefix) => row.command.includes(prefix + sep))
      || (linux && cacheDirUnder(row.pid, entry.prefixes))) found.set(row.pid, row);
  }
  for (const socket of entry.sockets) {
    const daemon = liveDaemon(socket);
    if (daemon && !lineage.has(daemon.pid)) found.set(daemon.pid, daemon);
  }
  return [...found.values()];
}

function kill(rows) {
  const ownGroup = linux ? inspectProcess(process.pid)?.groupId : undefined;
  for (const row of rows) {
    const current = inspectProcess(row.pid);
    if (!current || current.startIdentity !== row.startIdentity) continue;
    if (linux && current.groupId === current.pid && current.groupId !== ownGroup) {
      try { process.kill(-current.pid, 'SIGKILL'); } catch {}
    }
    try { process.kill(current.pid, 'SIGKILL'); } catch {}
  }
}

const describe = (rows) => rows.map(({ pid, command }) => `  ${pid} ${command.slice(0, 160)}`).join('\n');

async function reap(entry, graceMs) {
  let alive = survivors(entry);
  for (const deadline = Date.now() + graceMs; alive.length && Date.now() < deadline; alive = survivors(entry)) await delay(100);
  const leaked = alive;
  for (let attempt = 0; alive.length && attempt < 50; attempt++) {
    kill(alive);
    await delay(100);
    alive = survivors(entry);
  }
  rmSync(entry.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (alive.length) throw new Error(`Could not kill browser-tools processes under ${entry.root}:\n${describe(alive)}`);
  if (leaked.length) throw new Error(`Test left browser-tools processes running under ${entry.root}; killed:\n${describe(leaked)}`);
}

function reapAllNow() {
  for (const entry of guarded) {
    try { kill(survivors(entry)); } catch {}
    try { rmSync(entry.root, { recursive: true, force: true }); } catch {}
  }
}

let backstop = false;
function installBackstop() {
  if (backstop) return;
  backstop = true;
  process.on('exit', reapAllNow);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      reapAllNow();
      process.kill(process.pid, signal);
    });
  }
}

/**
 * Kill every daemon and browser the test started under `root`, after the test
 * body and its finally blocks have run, on success, failure or timeout.
 * `stateRoots` are the BROWSER_TOOLS_CACHE_DIR values the test uses, relative
 * to `root`. A leak fails the test; an earlier test failure stays the reported
 * error.
 */
export function guardBrowserProcesses(t, root, { stateRoots = ['.'], graceMs = 5000 } = {}) {
  const prefixes = pathForms(root);
  const sockets = stateRoots.map((state) => supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: join(root, state) } }));
  const entry = { root, prefixes, sockets };
  guarded.add(entry);
  installBackstop();
  t.after(() => reap(entry, graceMs));
}
