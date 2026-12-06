import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import {
  assertChromeBinaryLaunchable, browserToolsChromeBin, browserToolsChromeSourceDir, browserWSEndpoint, chromeLaunchArgs,
  chromeMajorFromVersion, chromeUserAgentForMajor, copyChromeProfile, isPortOccupied, launchedEndpointMatches, launchHeadlessChromeApp,
  profileCopyReady, removeChromeProfileLocks, resolveStartProfileName, waitForChromeEndpoint,
} from './browser-control.mjs';
import { hasLaunchArguments, inspectProcess, launchMarker, processSnapshot, signalJournaledProcess, usesLaunchProfile } from './supervisor-process.mjs';
import { matchJournaledLaunch, openLaunchJournal } from './supervisor-journal.mjs';
import { selectAnchoredSession } from './supervisor-anchor.mjs';
import { cloneIsStamped, cloneStamp, recoverCloneSwap, replaceClone } from './supervisor-clone.mjs';

import { chromeSessionEnv, supervisorSocketPath } from './supervisor-ipc.mjs';
import { trySupervisorLock } from './supervisor-lock.mjs';

const timeoutForStart = 20_000;
const profileReleaseGraceMs = 8_000;
const maxUnanchoredMs = 2 * 60 * 60_000;
async function requireHeadlessUserAgent(chromeBin, env, signal) {
  const message = 'Cannot determine Chrome version; refusing headless launch';
  signal?.throwIfAborted();
  const result = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const child = execFile(chromeBin, ['--version'], { env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' },
    (error, stdout) => error ? result.reject(error) : result.resolve(stdout));
  child.once('close', closed.resolve);
  // execFile does not pass its killSignal to the spawn abort handler.
  const cancel = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', cancel, { once: true });
  let stdout;
  try { stdout = await result.promise; }
  catch (cause) {
    signal?.throwIfAborted();
    throw new Error(message, { cause });
  } finally {
    await closed.promise;
    signal?.removeEventListener('abort', cancel);
  }
  signal?.throwIfAborted();
  const userAgent = chromeUserAgentForMajor(chromeMajorFromVersion(stdout));
  if (!userAgent) throw new Error(message);
  return userAgent;
}

function privateDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error(`Not a private Chrome directory: ${path}`);
}

async function reservePort(journal, signal) {
  const directory = dirname(supervisorSocketPath());
  const reserved = new Set(journal.list().map(({ port }) => port));
  for (let port = 9222; port < 9322; port++) {
    signal.throwIfAborted();
    if (reserved.has(port)) continue;
    const release = await trySupervisorLock(join(directory, `chrome-port-${port}.sqlite`));
    if (!release) continue;
    let claimed = false;
    try {
      const occupied = await isPortOccupied(port);
      signal.throwIfAborted();
      if (!occupied) {
        claimed = true;
        return { port, release };
      }
    } finally {
      if (!claimed) release();
    }
  }
  throw new Error('No Chrome debugging port is available');
}

function chromeScratchRoot(uid) {
  return join('/tmp', `browser-tools-${uid}`, 'c');
}

export function chromeScratchPath(id, uid = process.getuid()) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) throw new Error('Invalid Chrome launch ID');
  // Chrome appends its own temporary directory and SingletonSocket. Keep all
  // 128 bits of the launch ID without spending 36 bytes on its UUID spelling.
  const encoded = Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
  return join(chromeScratchRoot(uid), encoded);
}

export const BROWSER_SLOT_WAIT_MS = 30_000;

// Every Chrome a supervisor launches holds one of these per-user locks while it lives, whichever app
// or state root launched it, so the browser cap holds across all of them. A daemon that dies releases
// its locks; the next one re-takes them for the browsers it recovers.
async function tryBrowserSlot(directory, slots) {
  for (let slot = 0; slot < slots; slot++) {
    const release = await trySupervisorLock(join(directory, `browser-slot-${slot}.sqlite`));
    if (release) return release;
  }
  return null;
}

export async function reserveBrowserSlot({ directory, slots, waitMs = BROWSER_SLOT_WAIT_MS, signal, onFull }) {
  const deadline = performance.now() + waitMs;
  let evicted = false;
  for (;;) {
    signal?.throwIfAborted();
    const release = await tryBrowserSlot(directory, slots);
    if (release) return release;
    // Idle shared browsers give their slots up before anyone waits.
    if (!evicted && onFull) {
      evicted = true;
      if (await onFull()) continue;
    }
    if (performance.now() >= deadline) {
      throw new Error(`browser capacity reached: ${slots} supervised browsers are running for this user across all apps`);
    }
    await delay(250, undefined, { signal }).catch((error) => { signal?.throwIfAborted(); throw error; });
  }
}

export async function createChromeManager({ root, supervisor, slotDirectory = dirname(supervisorSocketPath()), slotWaitMs = BROWSER_SLOT_WAIT_MS, onBrowserSlotsFull }) {
  privateDirectory(slotDirectory);
  const journal = await openLaunchJournal(root);
  const profiles = join(root, 'supervisor', 'fresh');
  const clones = join(root, 'supervisor', 'clones');
  const tmp = chromeScratchRoot(process.getuid());
  const running = new Map();
  const slots = new Map();
  const groupOf = (record) => record.sessionId ?? record.id;
  const members = (id) => [...running.values()].filter((record) => groupOf(record) === id);

  const isReady = (record) => Boolean(record?.ready && !record.stopping);

  function requireReady(record) {
    if (!isReady(record)) throw new Error('Session is not open');
    if (anchorStatus(record) === false) throw new Error('Session anchor has exited');
  }

  function select(id, browserId, { forStop = false } = {}) {
    const group = members(id);
    const record = browserId === undefined ? group.findLast(isReady) : group.find(({ id }) => id === browserId);
    if (!record) throw new Error(browserId === undefined ? 'Session is not open' : 'Browser does not belong to this session');
    if (!forStop) requireReady(record);
    return record;
  }
  let starting = Promise.resolve();
  // Every start() until its caller sees the outcome, including launches still waiting for a slot.
  const pendingStarts = new Set();
  let launchAdmission = new AbortController();
  const lifetime = new AbortController();

  function paths(id, cloneKey) {
    const scratch = chromeScratchPath(id);
    if (cloneKey && !/^[\da-f]{64}$/.test(cloneKey)) throw new Error('Invalid Chrome clone key');
    return { userDataDir: cloneKey ? join(clones, cloneKey) : join(profiles, id),
      tempDir: process.platform === 'linux' ? scratch : null };
  }

  function validatePaths(record) {
    const expected = paths(record.id, record.cloneKey);
    if (expected.userDataDir !== record.userDataDir || expected.tempDir !== record.tempDir) throw new Error('Unexpected journaled Chrome paths');
  }

  function remove(record) {
    validatePaths(record);
    if (record.tempDir) rmSync(record.tempDir, { recursive: true, force: true });
    if (record.cloneKey) recoverCloneSwap(record);
    if (!record.cloneKey || record.clean) rmSync(record.userDataDir, { recursive: true, force: true });
    else if (record.pid !== null) {
      const stamp = join(record.userDataDir, cloneStamp);
      try { utimesSync(stamp, new Date(), new Date()); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    journal.remove(record.id);
    running.delete(record.id);
    slots.get(record.id)?.();
    slots.delete(record.id);
  }

  function state(record) {
    const current = inspectProcess(record.pid);
    return matchJournaledLaunch(record, current ? [current] : [], hasLaunchArguments).phase;
  }

  function requestStop(records, clean = false) {
    journal.markStoppingAll(records.map(({ id }) => id), { clean });
    for (const record of records) {
      record.stopping = true;
      if (clean) record.clean = true;
    }
  }

  function prepareClose(ids) {
    requestStop(ids.map((id) => running.get(id)).filter((record) => record && !record.stopping));
  }

  async function waitForExit(record, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (state(record) === 'exited') return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      // Linux can release cmdline before reporting a zombie or removing the PID.
      // Missing arguments prohibit signaling, but are not evidence of exit.
      await delay(Math.min(50, remaining));
    }
  }

  async function stop(record) {
    if (!record.stopping) requestStop([record]);
    if (record.pid === null) {
      const recovery = matchJournaledLaunch(record, processSnapshot(), hasLaunchArguments, usesLaunchProfile);
      if (recovery.phase === 'absent') return remove(record);
      if (recovery.phase !== 'running') throw new Error('Cannot safely identify pending Chrome');
      journal.started(record.id, recovery.process);
      Object.assign(record, { pid: recovery.process.pid, startIdentity: recovery.process.startIdentity });
    }
    if (state(record) === 'running') {
      try {
        const endpoint = await endpointFor(record);
        // Browser-level shutdown does not attach to page targets.
        await new Promise((resolve) => {
          const socket = new WebSocket(endpoint, { handshakeTimeout: 750 });
          const timer = setTimeout(() => socket.terminate(), 1250);
          socket.on('error', () => {});
          socket.once('close', () => { clearTimeout(timer); resolve(); });
          socket.once('open', () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
        });
        await waitForExit(record, 1000);
      } catch {
        // If CDP is unavailable, the signal path still re-verifies ownership.
      }
    }
    for (const [signal, wait] of [['SIGTERM', 2500], ['SIGKILL', 2000]]) {
      try {
        if (!signalJournaledProcess(record, signal, { detachedGroup: process.platform === 'linux' })) break;
      } catch (error) {
        // If argv disappeared just before the signal, wait for independent exit
        // evidence. Do not retry the signal against an unverified process.
        if (error.code === 'ERR_LAUNCH_ARGUMENTS' && await waitForExit(record, 1000)) break;
        throw error;
      }
      if (await waitForExit(record, wait)) break;
    }
    if (state(record) !== 'exited') throw new Error('Chrome exit could not be verified');
    // Renderer and utility processes can briefly outlive the browser process.
    // Several Chrome instances may be shutting down concurrently on a slow
    // host. A profile argument can prevent deletion but never authorizes a signal.
    const profileDeadline = performance.now() + profileReleaseGraceMs;
    while (processSnapshot().some((candidate) => usesLaunchProfile(record, candidate))) {
      if (performance.now() >= profileDeadline) throw new Error('Chrome profile release could not be verified');
      await delay(50);
    }
    remove(record);
  }

  async function endpointFor(record, { wait = false, signal } = {}) {
    const endpoint = wait
      ? await waitForChromeEndpoint(record.port, { timeoutMs: timeoutForStart, signal }) : await browserWSEndpoint(record.port, undefined, signal);
    if (!endpoint || !await launchedEndpointMatches({ port: record.port, endpoint,
      verifyListener: (pid) => pid === record.pid && state(record) === 'running',
    })) throw new Error('Cannot verify the Chrome debugging listener');
    return endpoint;
  }

  function anchorStatus(record) {
    if (!record.anchor) return undefined;
    const current = inspectProcess(record.anchor.pid);
    if (current && !current.startIdentity) return undefined;
    return current?.startIdentity === record.anchor.startIdentity;
  }

  function sessionAge(record) {
    const createdAt = record.sessionCreatedAt ?? record.createdAt;
    return Number.isFinite(createdAt) ? Math.max(0, Date.now() - createdAt) : 0;
  }

  function open(record, ageMs = sessionAge(record)) {
    const anchorAlive = record.anchor ? () => anchorStatus(record) : undefined;
    const browserExited = !record.pooled ? () => {
      if (record.pid === null) return false; // No verified launch yet.
      const phase = state(record);
      if (phase === 'unverified') throw new Error('Cannot verify session browser');
      return phase === 'exited';
    } : undefined;
    return supervisor.open({ id: record.id, groupId: groupOf(record), idleMs: record.idleMs, anchorAlive, browserExited,
      prepareClose, maxUnanchoredMs: record.pooled ? null : maxUnanchoredMs, ageMs });
  }

  function inspectRecovery(record, processes) {
    validatePaths(record);
    const recovery = matchJournaledLaunch(record, processes, hasLaunchArguments, usesLaunchProfile);
    // A verified exit with a lingering profile user reserves paths and capacity,
    // but does not permit signaling the process still naming the profile.
    const draining = record.pid !== null && recovery.phase === 'unverified'
      && matchJournaledLaunch(record, processes, hasLaunchArguments).phase === 'exited';
    if ((recovery.phase === 'unverified' && !draining) || record.marker !== launchMarker(record.id)) {
      throw new Error(`Cannot safely recover Chrome launch ${record.id}`);
    }
    return { recovery, draining };
  }

  try {
    privateDirectory(profiles);
    privateDirectory(clones);
    if (process.platform === 'linux') privateDirectory(tmp);
    const records = journal.list();
    // Validate the entire inventory before changing journal rows, adopting
    // browsers, or deleting any launch data. Refresh evidence before acting
    // on each entry because process state can change after the initial snapshot.
    if (records.length) {
      const snapshot = processSnapshot();
      const profilesSeen = new Set();
      for (const record of records) {
        inspectRecovery(record, snapshot);
        if (profilesSeen.has(record.userDataDir)) throw new Error('Duplicate journaled Chrome profile');
        profilesSeen.add(record.userDataDir);
      }
    }
    const retire = [];
    for (const record of records) {
      const { recovery, draining } = inspectRecovery(record, processSnapshot());
      if (recovery.phase !== 'running' && !draining) { remove(record); continue; }
      if (record.pid === null) {
        journal.started(record.id, recovery.process);
        Object.assign(record, { pid: recovery.process.pid, startIdentity: recovery.process.startIdentity });
      }
      const alive = anchorStatus(record);
      const ageMs = sessionAge(record);
      let closeReason = null;
      if (draining) closeReason = 'Waiting for recovered Chrome profile release';
      // Leases lived on connections to the old daemon; they cannot be handed back.
      else if (record.pooled) closeReason = 'Retiring recovered pooled browser';
      else if (alive === false) closeReason = 'Anchor exited';
      else if (alive !== true && ageMs >= maxUnanchoredMs) closeReason = 'Unanchored session lifetime exceeded';
      else if (record.stopping || record.clean) closeReason = 'Resuming interrupted browser shutdown';
      open(record, ageMs);
      record.ready = closeReason === null;
      running.set(record.id, record);
      // A recovered browser exists whether or not a slot is free; it takes one if it can.
      const slot = await tryBrowserSlot(slotDirectory, supervisor.limits.browser);
      if (slot) slots.set(record.id, slot);
      await supervisor.allocate(record.id, 'browser', () => ({ value: record, close: () => stop(record) }), { recovering: true });
      if (closeReason) retire.push({ id: record.id, closeReason });
    }
    // Do not add independent shutdown grace periods together at startup. A
    // failed stop keeps its reservation and is retried by the next sweep.
    await Promise.all(retire.map(({ id, closeReason }) => supervisor.close(id, closeReason).catch((error) => {
      console.error('Recovered browser shutdown will be retried:', error);
    })));
  } catch (error) {
    // An unsuccessful daemon restart must not terminate already-adopted windows.
    journal.close();
    throw error;
  }

  function collectClones(now = Date.now()) {
    let processes;
    const reserved = new Set(journal.list().map(({ cloneKey }) => cloneKey));
    const removed = [];
    for (const entry of readdirSync(clones, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\da-f]{64}$/.test(entry.name) || reserved.has(entry.name)) continue;
      const directory = join(clones, entry.name);
      let age;
      try { age = now - lstatSync(join(directory, cloneStamp)).mtimeMs; }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        age = now - lstatSync(directory).mtimeMs;
      }
      if (age < 14 * 24 * 60 * 60_000) continue;
      processes ??= processSnapshot();
      if (processes.some((candidate) => usesLaunchProfile({ userDataDir: directory }, candidate))) continue;
      rmSync(directory, { recursive: true, force: true });
      removed.push(entry.name);
    }
    return removed;
  }

  function resolve(anchor) {
    const groups = new Map([...running.values()].filter(isReady)
      .map((record) => [groupOf(record), { ...record, id: groupOf(record) }]));
    return selectAnchoredSession(anchor, groups.values());
  }

  function start(args, signal) {
    const admission = launchAdmission.signal;
    if (admission.aborted) return Promise.reject(admission.reason);
    const launchSignal = AbortSignal.any([lifetime.signal, admission, ...(signal ? [signal] : [])]);
    // Wait for a slot before joining the launch chain, so a waiting launch never blocks stop --all.
    const slot = { release: null, owned: false };
    const reserved = reserveBrowserSlot({ directory: slotDirectory, slots: supervisor.limits.browser, waitMs: slotWaitMs,
      signal: launchSignal, onFull: onBrowserSlotsFull }).then((release) => { slot.release = release; });
    const next = reserved.then(() => {
      const run = starting.then(() => { launchSignal.throwIfAborted(); return launch(args, launchSignal, slot); });
      starting = run.catch(() => {});
      return run;
    }).catch((error) => {
      if (!slot.owned) slot.release?.();
      throw error;
    });
    pendingStarts.add(next);
    next.then(() => pendingStarts.delete(next), () => pendingStarts.delete(next));
    return next;
  }

  async function launch({ headless = false, idleMs = headless ? 15 * 60_000 : null, anchorPid, anchorIdentity, env: envInput, extensionDebugging = false, profileName, taskName, includeGoogle = false, forceProfileSync = false, sessionId, joinAnchor = false,
    chromeBin = browserToolsChromeBin(), pooled = false, extraArgs = [] }, clientSignal, slot) {
    if (typeof headless !== 'boolean' || typeof extensionDebugging !== 'boolean') throw new TypeError('Invalid Chrome launch options');
    const env = chromeSessionEnv(envInput);
    if (!headless && process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) throw new Error('No Linux display; use --headless');
    let anchor = null;
    if (sessionId !== undefined) {
      const existing = select(sessionId);
      if (pooled || existing.pooled) throw new Error('Pooled browsers cannot join a dedicated session');
      anchor = existing.anchor;
    } else if (anchorPid !== undefined) {
      const current = inspectProcess(anchorPid);
      if (!current?.startIdentity || (anchorIdentity !== undefined && current.startIdentity !== anchorIdentity)) {
        throw new Error('Cannot verify session anchor');
      }
      anchor = { pid: current.pid, startIdentity: current.startIdentity };
      if (joinAnchor) sessionId = resolve(anchor) ?? undefined;
    }
    chromeBin = assertChromeBinaryLaunchable(chromeBin, { env });
    const userAgent = headless ? await requireHeadlessUserAgent(chromeBin, env, clientSignal) : null;
    clientSignal?.throwIfAborted();
    collectClones();
    if (typeof includeGoogle !== 'boolean' || typeof forceProfileSync !== 'boolean') throw new TypeError('Invalid profile options');
    const requested = typeof profileName === 'string' || typeof taskName === 'string';
    const sourceDir = requested ? browserToolsChromeSourceDir() : undefined;
    const { resolvedProfileName } = requested ? resolveStartProfileName({ profileName, taskName, sourceDir }) : {};
    const source = resolvedProfileName ? realpathSync(sourceDir) : null;
    const cloneKey = source ? createHash('sha256').update(JSON.stringify([source, resolvedProfileName, includeGoogle])).digest('hex') : null;
    if (cloneKey) {
      if (journal.list().some((launch) => launch.cloneKey === cloneKey)) throw new Error('This profile clone is already reserved by another session');
      const clone = { userDataDir: join(clones, cloneKey) };
      if (processSnapshot().some((candidate) => usesLaunchProfile(clone, candidate))) {
        throw new Error('This profile clone is still in use by a live process');
      }
    }
    const id = randomUUID();
    const createdAt = Date.now();
    const launchPaths = paths(id, cloneKey);
    const { port, release: releasePort } = await reservePort(journal, clientSignal);
    let opened = false;
    try {
      const existing = sessionId === undefined ? undefined : select(sessionId); // Recheck after asynchronous admission probes.
      const record = { id, sessionId: sessionId ?? id, sessionCreatedAt: existing?.sessionCreatedAt ?? existing?.createdAt ?? createdAt, port, createdAt, marker: launchMarker(id), ...launchPaths, cloneKey, headless, extensionDebugging, idleMs, anchor, pooled, pid: null, startIdentity: null };
      open(record);
      opened = true;
      const launchDone = Promise.withResolvers();
      try {
        await supervisor.allocate(id, 'browser', () => {
          journal.intent(record);
          running.set(id, record);
          // From here the record's removal releases the slot.
          if (slot?.release) {
            slots.set(id, slot.release);
            slot.owned = true;
          }
          return { value: record, close: async () => { await launchDone.promise; await stop(record); } };
        });
        const hold = supervisor.begin(id);
        try {
          if (cloneKey) {
            if (forceProfileSync || !cloneIsStamped(record.userDataDir) || !profileCopyReady(resolvedProfileName, record.userDataDir)) {
              replaceClone(record, (destDir) => copyChromeProfile(resolvedProfileName, { sourceDir: source, destDir, includeGoogle }));
            } else removeChromeProfileLocks(record.userDataDir);
          } else mkdirSync(record.userDataDir, { mode: 0o700 });
          if (record.tempDir) mkdirSync(record.tempDir, { mode: 0o700 });
          const args = [...chromeLaunchArgs({ port, profileName: resolvedProfileName, userDataDir: record.userDataDir, headless, userAgent, extensionDebugging }), record.marker, ...extraArgs];
          const options = { ...env, ...(record.tempDir ? { TMPDIR: record.tempDir } : {}) };
          // Wait for NSWorkspace to finish submitting the launch before teardown
          // attempts to resolve the pending journal intent. Cancelling the
          // helper would not cancel a launch already submitted to NSWorkspace.
          let proc = headless ? await launchHeadlessChromeApp({ chromeBin, args, env: options }) : null;
          if (!proc) {
            hold.signal.throwIfAborted();
            clientSignal?.throwIfAborted();
            proc = spawn(chromeBin, args, { stdio: 'ignore', detached: true, env: options });
            await new Promise((resolve, reject) => {
              proc.once('spawn', resolve);
              proc.on('error', reject);
            });
            proc.unref();
          }
          const deadline = performance.now() + timeoutForStart;
          while (performance.now() < deadline) {
            const current = inspectProcess(proc.pid);
            if (!current) throw new Error('Chrome exited during startup');
            if (current.startIdentity && hasLaunchArguments(record, current)) {
              journal.started(id, current);
              Object.assign(record, { pid: current.pid, startIdentity: current.startIdentity });
              break;
            }
            await delay(50);
          }
          if (record.pid === null) throw new Error('Cannot verify Chrome process');
          hold.signal.throwIfAborted();
          clientSignal?.throwIfAborted();
          const signal = clientSignal ? AbortSignal.any([hold.signal, clientSignal]) : hold.signal;
          const endpoint = await endpointFor(record, { wait: true, signal });
          signal.throwIfAborted();
          if (record.stopping) throw new Error('Session is closing');
          if (anchorStatus(record) === false) throw new Error('Session anchor has exited');
          record.ready = true;
          return { id: groupOf(record), browserId: id, port, endpoint, pid: record.pid, userDataDir: record.userDataDir };
        } finally { hold.release(); }
      } finally { launchDone.resolve(); }
    } catch (error) {
      if (opened) {
        try { await supervisor.close(id); } catch (cleanup) { throw new AggregateError([error, cleanup], `${error.message}; ${cleanup.message}`); }
      }
      throw error;
    } finally {
      // Do not hand the port to another supervisor while Chrome is still starting.
      releasePort();
    }
  }

  return {
    start,
    cancelLaunchesForShutdown() { lifetime.abort(new Error('Browser launch cancelled by daemon shutdown')); },
    async waitForLaunches() { await Promise.allSettled([starting, ...pendingStarts]); },
    suspendLaunches() {
      launchAdmission.abort(new Error('Browser launch cancelled by stop --all'));
      return () => { launchAdmission = new AbortController(); };
    },
    resolve,
    requestStopAll() { requestStop([...running.values()]); },
    select: (id, browserId) => select(id, browserId).id,
    async stopSession(id, { clean = false, browserId } = {}) {
      const group = browserId === undefined ? members(id) : [select(id, browserId, { forStop: true })];
      requestStop(group, clean);
      if (browserId === undefined) await supervisor.closeGroup(id);
      else await supervisor.close(browserId);
      return { stopped: true };
    },
    noteStatusActivity(id, browserId) {
      const group = members(id);
      if (!group.length) throw new Error('Session is not open');
      const record = browserId === undefined ? group.findLast(isReady) : group.find(({ id }) => id === browserId);
      if (browserId !== undefined && !record) throw new Error('Browser does not belong to this session');
      // Closing browsers remain visible for diagnostics, without refreshing idle.
      if (isReady(record) && anchorStatus(record) !== false) supervisor.begin(record.id).release();
    },
    inventory(items, recorders = []) {
      const groups = new Map();
      for (const item of items) {
        const record = running.get(item.id);
        if (!record) { groups.set(item.id, item); continue; }
        const { id: browserId, pid, port, headless, idleMs, anchor, pooled } = record;
        const closing = item.closing || Boolean(record.stopping);
        const id = groupOf(record);
        const browser = { pid, port, headless, pooled };
        const group = groups.get(id) ?? { id, anchor, busy: 0, idleForMs: Infinity, closing: true, resources: [], browsers: [] };
        if (!group.browser || (isReady(record) && !closing)) Object.assign(group, { browser, idleMs });
        group.busy += item.busy;
        group.idleForMs = Math.min(group.idleForMs, item.idleForMs);
        group.closing &&= closing;
        group.resources.push(...item.resources);
        group.browsers.push({ id: browserId, ...browser, idleMs, closing,
          recorders: recorders.filter((recorder) => recorder.browserId === browserId) });
        groups.set(id, group);
      }
      return [...groups.values()];
    },
    gc: () => ({ removedClones: collectClones() }),
    async stop(id, { clean = false } = {}) {
      const record = running.get(id);
      if (record) requestStop([record], clean);
      await supervisor.close(id);
      return { stopped: true };
    },
    async endpoint(id, { requireExtensionDebugging = false, signal } = {}) {
      const record = running.get(id);
      requireReady(record);
      const hold = supervisor.begin(id);
      try {
        if (requireExtensionDebugging && !record.extensionDebugging) {
          throw new Error('Extension loading requires a session started with --extension-debugging or --extension');
        }
        const probeSignal = signal ? AbortSignal.any([signal, hold.signal]) : hold.signal;
        const endpoint = await endpointFor(record, { signal: probeSignal });
        probeSignal.throwIfAborted();
        requireReady(record);
        return endpoint;
      } finally { hold.release(); }
    },
    async close() { await starting; journal.close(); },
  };
}
