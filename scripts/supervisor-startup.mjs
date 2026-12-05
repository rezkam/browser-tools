import { execFile, spawn } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openSupervisorRequest, streamSupervisorRequest, supervisorLockPath, supervisorRequest } from './supervisor-ipc.mjs';
import { trySupervisorLock } from './supervisor-lock.mjs';
import { hasSupervisorPidFile, supervisorOwnerMayBeAlive } from './supervisor-pidfile.mjs';

const bin = fileURLToPath(new URL('../bin/browser-tools.mjs', import.meta.url));
const pending = new Map();

async function statusIfRunning(path) {
  try { return await supervisorRequest(path, 'daemon.status', { readyOnly: true }, { timeoutMs: 2000 }); }
  catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    return null;
  }
}

// Retry only a failed connection, not a command that the daemon might have run.
async function recoverRequest(request, path, command, args, options) {
  try { return await request(path, command, args, options); }
  catch (error) {
    // A daemon can die after claiming ownership but before binding its socket.
    // Do not spawn on a fresh root with neither a socket nor an owner record.
    if (error.code !== 'ECONNREFUSED' && !(error.code === 'ENOENT' && hasSupervisorPidFile(path))) throw error;
    await ensureSupervisor(path);
    return request(path, command, args, options);
  }
}

export const recoverSupervisorRequest = (path, command, args, options) =>
  recoverRequest(supervisorRequest, path, command, args, options);
export const recoverOpenSupervisorRequest = (path, command, args, options) =>
  recoverRequest(openSupervisorRequest, path, command, args, options);

export const recoverStreamSupervisorRequest = (path, command, args, options) =>
  recoverRequest(streamSupervisorRequest, path, command, args, options);

export function ensureSupervisor(path, env = process.env) {
  if (!pending.has(path)) pending.set(path, start().finally(() => pending.delete(path)));
  return pending.get(path);

  async function start() {
    if (!isBuiltin('node:sqlite')) {
      const { stdout } = await promisify(execFile)(process.execPath, ['--experimental-sqlite', bin, 'daemon', 'start', '--ready-only'], { env, timeout: 12_000 });
      return JSON.parse(stdout);
    }
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const existing = await statusIfRunning(path);
      if (existing) return existing;
      const release = await trySupervisorLock(supervisorLockPath(path, 'startup'));
      if (!release) { await delay(50); continue; }
      try {
        const running = await statusIfRunning(path);
        if (running) return running;
        if (supervisorOwnerMayBeAlive(path)) {
          await delay(50);
          continue;
        }
        let spawnError;
        const child = spawn(process.execPath, ['--experimental-sqlite', bin, 'daemon', 'run'], {
          detached: true, env, stdio: 'ignore',
        });
        child.on('error', (error) => { spawnError = error; });
        child.unref();
        while (performance.now() < deadline) {
          if (spawnError) throw spawnError;
          const started = await statusIfRunning(path);
          if (started) return started;
          if (child.exitCode !== null || child.signalCode !== null) {
            // Another owner may still be starting or stopping; retry under the election lock.
            if (child.exitCode !== 75) throw new Error(`Supervisor exited during startup (${child.signalCode ?? child.exitCode})`);
            break;
          }
          await delay(50);
        }
      } finally {
        release();
      }
      await delay(50);
    }
    throw new Error('Timed out waiting for the supervisor to start');
  }
}
