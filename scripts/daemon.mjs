import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { isAbsolute } from 'node:path';
import { createSupervisor } from './supervisor.mjs';
import { supervisorLockPath, supervisorRequest, supervisorSocketPath, supervisorStateRoot } from './supervisor-ipc.mjs';
import { listenSupervisor } from './supervisor-server.mjs';
import { collectArtifacts } from './supervisor-artifacts.mjs';
import { trySupervisorLock } from './supervisor-lock.mjs';
import { claimSupervisorPidFile } from './supervisor-pidfile.mjs';
import { ensureSupervisor, recoverSupervisorRequest } from './supervisor-startup.mjs';
import { nearestAnchor } from './supervisor-anchor.mjs';
import { createSupervisorEndpoints } from './supervisor-endpoint.mjs';
import { assertRebrowserConfig } from './rebrowser-config.mjs';

// Which release a daemon runs: the first client on a host starts it, so clients may differ.
function packageVersion() {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version;
}

export async function runDaemonCommand([command, ...args]) {
  const readyOnly = command === 'start' && args.length === 1 && args[0] === '--ready-only';
  if ((args.length && !readyOnly) || !['run', 'start', 'status', 'stop'].includes(command)) {
    throw new Error('Usage: browser-tools daemon run|start|status|stop');
  }
  const patchConfig = ['run', 'start'].includes(command) ? assertRebrowserConfig() : null;
  if ((command === 'run' || command === 'start') && !isBuiltin('node:sqlite')) {
    if (process.execArgv.includes('--experimental-sqlite')) throw new Error('This Node build does not provide SQLite locking');
    const child = spawn(process.execPath, ['--experimental-sqlite', ...process.argv.slice(1)], { stdio: 'inherit' });
    const forward = () => child.kill('SIGTERM');
    process.on('SIGTERM', forward);
    try {
      const [code] = await once(child, 'exit');
      process.exitCode = code ?? 1;
    } finally { process.off('SIGTERM', forward); }
    return;
  }
  const path = supervisorSocketPath();
  if (command === 'start') {
    const ready = await ensureSupervisor(path);
    console.log(JSON.stringify(readyOnly ? ready : await supervisorRequest(path, 'daemon.status'), null, 2));
    return;
  }
  if (command !== 'run') {
    const options = command === 'stop' ? { timeoutMs: 65_000 } : undefined;
    console.log(JSON.stringify(await recoverSupervisorRequest(path, `daemon.${command}`, {}, options), null, 2));
    return;
  }
  const release = await trySupervisorLock(supervisorLockPath(path, 'owner'));
  if (!release) {
    console.error('Supervisor already owns this state root');
    process.exitCode = 75;
    return;
  }
  let releasePid;
  try {
    releasePid = claimSupervisorPidFile(path);
    if (!releasePid) {
      console.error('Supervisor PID file identifies a live owner');
      process.exitCode = 75;
      return;
    }
    let stat;
    try { stat = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat) {
      if (!stat.isSocket()) throw new Error(`Not a supervisor socket: ${path}`);
      // An older preview may be running without the lock; never unlink a responsive listener.
      try {
        await supervisorRequest(path, 'daemon.status', { readyOnly: true }, { timeoutMs: 2000 });
        console.error('Supervisor socket already has a listener');
        process.exitCode = 75;
        return;
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      }
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const { maxManagedBrowsers } = await import('./browser-control.mjs');
    const supervisor = createSupervisor({ maxBrowsers: maxManagedBrowsers(), autoSweep: false,
      // Linux checks an anchor directly through procfs. On macOS each check
      // currently uses a process-table snapshot, so keep its existing cadence.
      anchorPollMs: process.platform === 'linux' ? 100 : undefined });
    const { createChromeManager } = await import('./supervisor-chrome.mjs');
    const root = supervisorStateRoot();
    let pool;
    // Browser slots are per user on purpose. A test suite names its own directory so it neither takes
    // nor waits for the slots of apps running on the same machine.
    const slotDirectory = process.env.BROWSER_TOOLS_SLOT_DIR || undefined;
    if (slotDirectory !== undefined && !isAbsolute(slotDirectory)) throw new Error('BROWSER_TOOLS_SLOT_DIR must be an absolute path');
    const chrome = await createChromeManager({ root, supervisor, slotDirectory,
      onBrowserSlotsFull: async () => (await pool?.stopIdleBrowsers()) ?? false });
    const endpoints = createSupervisorEndpoints({ supervisor, endpoint: chrome.endpoint });
    try {
      let loadingRecorders;
      let recorders;
      let stoppingAll;
      let admissionEpoch = 0;
      const inventory = (items) => chrome.inventory(items, recorders?.inventory());
      const daemon = await listenSupervisor({ path, supervisor,
        async shutdown() {
          chrome.cancelLaunchesForShutdown();
          await supervisor.shutdown();
          await chrome.waitForLaunches();
        },
        sessionInventory: inventory, selectBrowser: chrome.select,
        extraStatus: () => ({ patchConfig, package: packageVersion(), limits: supervisor.limits,
          pool: pool?.status() ?? null, pools: pool?.inventory() ?? [] }),
        dispatch: async (command, args, signal) => {
        switch (command) {
          case 'browser.start': {
            const { headless, anchorPid, cliPid, idleMs, env, extensionDebugging, profileName, taskName, includeGoogle, forceProfileSync, sessionId } = args;
            const anchor = anchorPid === undefined && cliPid !== undefined ? nearestAnchor(cliPid) : null;
            collectArtifacts(root);
            return chrome.start({ headless, anchorPid: anchorPid ?? anchor?.pid, anchorIdentity: anchor?.startIdentity,
              idleMs, env, extensionDebugging, profileName, taskName, includeGoogle, forceProfileSync,
              sessionId, joinAnchor: Boolean(anchor) }, signal);
          }
          case 'browser.resolve': return { id: chrome.resolve(nearestAnchor(args.cliPid)) };
          case 'browser.status': {
            chrome.noteStatusActivity(args.id, args.browserId);
            const session = inventory(supervisor.status()).find(({ id }) => id === args.id);
            return args.browserId === undefined ? session : session.browsers.find(({ id }) => id === args.browserId);
          }
          case 'browser.publishEndpoint': return endpoints.issue(chrome.select(args.id, args.browserId));
          case 'browser.endpoint': return chrome.endpoint(args.id, { signal, requireExtensionDebugging: args.requireExtensionDebugging === true });
          case 'browser.stop': return chrome.stopSession(args.id, { clean: args.clean === true, browserId: args.browserId });
          case 'browser.stopAll': {
            if (stoppingAll) return stoppingAll;
            admissionEpoch++;
            const resume = chrome.suspendLaunches();
            stoppingAll = Promise.resolve().then(async () => {
              chrome.requestStopAll();
              const sessions = chrome.inventory(supervisor.status());
              const pools = sessions.filter(({ resources }) => resources.some(({ kind }) => kind === 'pool'));
              const close = ({ id }) => supervisor.closeGroup(id);
              const results = [...await Promise.allSettled(pools.map(close)),
                ...await Promise.allSettled(sessions.filter((session) => !pools.includes(session)).map(close))];
              // Include preflight work that did not yet reserve a browser slot.
              await chrome.waitForLaunches();
              const failed = results.filter(({ status }) => status === 'rejected');
              if (failed.length) {
                const describe = (error) => error instanceof AggregateError
                  ? `${error.message}: ${error.errors.map(describe).join('; ')}` : String(error?.message ?? error);
                throw new Error(`Could not stop ${failed.length} session(s): ${failed.map(({ reason }) => describe(reason)).join('; ')}`);
              }
              return { stopped: true };
            }).finally(() => { resume(); stoppingAll = undefined; });
            return stoppingAll;
          }
          case 'browser.gc': {
            const result = chrome.gc();
            const removedArtifacts = collectArtifacts(root);
            return { ...result, removedArtifacts };
          }
          case 'pool.serve': {
            if (stoppingAll) throw new Error('Pool admission is suspended by stop --all');
            const epoch = admissionEpoch;
            const { createSupervisorPool } = await import('./supervisor-pool.mjs');
            if (epoch !== admissionEpoch) throw new Error('Pool admission cancelled by stop --all');
            pool ??= createSupervisorPool({ supervisor, chrome });
            return pool.serve(args, signal);
          }
          case 'pool.stop': return pool?.stop(args.id) ?? { stopped: true };
          case 'recording.start':
          case 'recording.status':
          case 'recording.stop': {
            loadingRecorders ??= import('./supervisor-recorders.mjs').then(({ createSupervisorRecorders }) =>
              (recorders = createSupervisorRecorders({ supervisor, endpoint: chrome.endpoint })));
            return (await loadingRecorders)(command.split('.')[1], { ...args, id: chrome.select(args.id, args.browserId) });
          }
          default: throw new Error(`Unknown supervisor command: ${command}`);
        }
      } });
      supervisor.startSweeps();
      const stop = () => { void daemon.stop().catch(console.error); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      try { await daemon.closed; } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    } finally {
      try { await endpoints.close(); } finally { await chrome.close(); }
    }
  } finally {
    try { releasePid?.(); } finally { release(); }
  }
}
