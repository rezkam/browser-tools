import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromeScratchPath, createChromeManager } from '../scripts/supervisor-chrome.mjs';
import { supervisorSocketPath } from '../scripts/supervisor-ipc.mjs';
import { openLaunchJournal } from '../scripts/supervisor-journal.mjs';
import { inspectProcess, launchMarker } from '../scripts/supervisor-process.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';

test('recovery starts independent terminal browser stops without waiting for a sibling to exit', { timeout: 10_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-shutdown-parallel-')));
  supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
  const supervisor = createSupervisor({ autoSweep: false });
  const children = new Map();
  let manager;
  let mock;
  try {
    const journal = await openLaunchJournal(root);
    try {
      for (const [index, port] of [29418, 29419].entries()) {
        const id = randomUUID();
        const marker = launchMarker(id);
        const userDataDir = join(root, 'supervisor', 'fresh', id);
        const tempDir = process.platform === 'linux' ? chromeScratchPath(id) : null;
        journal.intent({ id, port, userDataDir, tempDir, marker, stopping: true, pooled: index === 1 });
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--',
          `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, marker], { stdio: 'ignore' });
        children.set(child.pid, { child, exited: once(child, 'exit') });
        await once(child, 'spawn');
        journal.started(id, inspectProcess(child.pid));
      }
    } finally { journal.close(); }
    const kill = process.kill;
    const signaled = new Set();
    const escalations = [];
    mock = t.mock.method(process, 'kill', (pid, signal) => {
      if (!children.has(pid)) return kill(pid, signal);
      if (signal !== 'SIGTERM') { escalations.push(pid); return kill(pid, signal); }
      signaled.add(pid);
      // Neither child can finish gracefully before both stops have started.
      if (signaled.size === children.size) {
        for (const target of signaled) if (inspectProcess(target)) kill(target, signal);
      }
      return true;
    });
    manager = await createChromeManager({ root, supervisor });
    assert.equal(signaled.size, 2);
    assert.deepEqual(escalations, []);
    assert.deepEqual(supervisor.status(), []);
  } finally {
    mock?.mock.restore();
    for (const { child, exited } of children.values()) { child.kill('SIGKILL'); await exited; }
    try { await supervisor.shutdown(); }
    finally { await manager?.close(); rmSync(root, { force: true, recursive: true }); }
  }
});

test('recovery reserves a draining profile without blocking a healthy browser', { timeout: 20_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-shutdown-draining-')));
  const supervisor = createSupervisor({ tickMs: 60_000 });
  const children = [];
  const launch = async (args) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--', ...args], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    children.push({ child, exited });
    await once(child, 'spawn');
    return { child, exited };
  };
  let manager;
  try {
    supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
    const journal = await openLaunchJournal(root);
    async function seed(port, sessionId) {
      const id = randomUUID();
      const userDataDir = join(root, 'supervisor', 'fresh', id);
      const tempDir = process.platform === 'linux' ? chromeScratchPath(id) : null;
      const marker = launchMarker(id);
      mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      journal.intent({ id, sessionId, port, userDataDir, tempDir, marker, headless: true, idleMs: null });
      const fixture = await launch([`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, marker]);
      journal.started(id, inspectProcess(fixture.child.pid));
      return { id, userDataDir, ...fixture };
    }
    let draining, healthy, latest;
    try {
      draining = await seed(29415);
      healthy = await seed(29416);
      latest = await seed(29417, healthy.id);
    } finally { journal.close(); }
    const helper = await launch(['--type=utility', `--user-data-dir=${draining.userDataDir}`]);
    const identity = inspectProcess(helper.child.pid).startIdentity;
    draining.child.kill('SIGKILL');
    await draining.exited;
    const diagnostic = t.mock.method(console, 'error', () => {});
    manager = await createChromeManager({ root, supervisor });
    assert(diagnostic.mock.calls.some(({ arguments: args }) => args[1]?.errors?.[0]?.message.includes('profile release')));
    assert.deepEqual(supervisor.status().map(({ id, closing }) => [id, closing]), [[draining.id, true], [healthy.id, false], [latest.id, false]]);
    assert.throws(() => manager.select(draining.id), /Session is not open/);
    assert.equal(manager.select(healthy.id), latest.id);
    const group = () => manager.inventory(supervisor.status()).find(({ id }) => id === healthy.id);
    assert.equal(group().browser.pid, latest.child.pid);
    const finalizer = Promise.withResolvers();
    const entered = Promise.withResolvers();
    await supervisor.allocate(latest.id, 'recorder', () => ({ close: () => { entered.resolve(); return finalizer.promise; } }));
    const stopping = manager.stopSession(healthy.id, { browserId: latest.id });
    try {
      await entered.promise;
      assert(inspectProcess(latest.child.pid), 'the newest browser remains alive during finalization');
      assert.equal(manager.select(healthy.id), healthy.id);
      assert.equal(group().browser.pid, healthy.child.pid);
      assert.deepEqual(group().browsers.map(({ id, closing }) => [id, closing]), [[healthy.id, false], [latest.id, true]]);
    } finally { finalizer.resolve(); await stopping; }
    assert(existsSync(draining.userDataDir));
    assert.equal(inspectProcess(helper.child.pid)?.startIdentity, identity, 'profile usage does not authorize signaling');
    helper.child.kill('SIGTERM');
    await helper.exited;
    await supervisor.sweep();
    assert.deepEqual(supervisor.status().map(({ id }) => id), [healthy.id]);
    assert(!existsSync(draining.userDataDir));
    assert(existsSync(healthy.userDataDir));
  } finally {
    for (const { child, exited } of children) { child.kill('SIGKILL'); await exited; }
    try { await supervisor.shutdown(); }
    finally {
      await manager?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('recovery waits for a slow profile helper to exit before removing the profile', { timeout: 15_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-shutdown-slow-helper-')));
  supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
  const id = randomUUID();
  const userDataDir = join(root, 'supervisor', 'fresh', id);
  const tempDir = process.platform === 'linux' ? chromeScratchPath(id) : null;
  const marker = launchMarker(id);
  const supervisor = createSupervisor({ tickMs: 60_000 });
  let child, exited, manager;
  try {
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    const browser = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--', '--remote-debugging-port=29420', `--user-data-dir=${userDataDir}`, marker], { stdio: 'ignore' });
    const browserExited = once(browser, 'exit');
    try {
      await once(browser, 'spawn');
      const journal = await openLaunchJournal(root);
      try {
        journal.intent({ id, port: 29420, userDataDir, tempDir, marker, stopping: true });
        journal.started(id, inspectProcess(browser.pid));
      } finally { journal.close(); }
    } finally { browser.kill('SIGKILL'); await browserExited; }
    child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3500)', '--', '--type=utility', `--user-data-dir=${userDataDir}`], { stdio: 'ignore' });
    exited = once(child, 'exit');
    await once(child, 'spawn');
    manager = await createChromeManager({ root, supervisor });
    assert.deepEqual(supervisor.status(), []);
    assert.deepEqual(await exited, [0, null], 'the helper exits without being signaled');
    assert(!existsSync(userDataDir));
  } finally {
    child?.kill('SIGKILL');
    await exited;
    await supervisor.shutdown();
    await manager?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// The process and on-disk state are real; the only injected failure is EPERM
// on signals to this exact fixture PID. No installed browser is required.
for (const reason of ['clean', 'plain', 'unanchored expiry', 'daemon shutdown', 'expired while offline', 'anchor exits before sweep', 'launch arguments disappear']) test(`supervisor resumes failed shutdown after recovery (${reason})`, {
  timeout: 10_000,
  skip: !['darwin', 'linux'].includes(process.platform),
}, async () => {
  const clean = reason === 'clean';
  let time = 0;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-shutdown-retry-')));
  const id = randomUUID();
  const cloneKey = 'a'.repeat(64);
  const userDataDir = join(root, 'supervisor', 'clones', cloneKey);
  const tempDir = process.platform === 'linux' ? chromeScratchPath(id) : null;
  const probeEntered = Promise.withResolvers();
  let stallProbe = false;
  const listener = createServer((_request, response) => {
    if (stallProbe) probeEntered.resolve();
    else response.writeHead(404).end();
  });
  let child;
  let exited;
  let manager;
  let supervisor;
  let deny;
  let owner;
  let ownerExited;
  try {
    if (reason === 'anchor exits before sweep') {
      owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
      ownerExited = once(owner, 'exit');
      await once(owner, 'spawn');
    }
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    const marker = launchMarker(id);
    supervisorSocketPath({ env: { BROWSER_TOOLS_CACHE_DIR: root } });
    const journal = await openLaunchJournal(root);
    try {
      mkdirSync(join(root, 'supervisor', 'clones'), { mode: 0o700 });
      mkdirSync(userDataDir, { mode: 0o700 });
      writeFileSync(join(userDataDir, '.browser-tools-clone'), 'fixture', { mode: 0o600 });
      if (tempDir) mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      const createdAt = Date.now() - 3 * 60 * 60_000;
      const anchorPid = owner?.pid ?? (reason === 'plain' ? process.pid : undefined);
      const anchor = anchorPid ? { pid: anchorPid, startIdentity: inspectProcess(anchorPid).startIdentity } : undefined;
      journal.intent({ id, port, userDataDir, cloneKey, tempDir, marker, headless: true, idleMs: null, anchor,
        createdAt: reason === 'expired while offline' || anchor ? createdAt : Date.now() });
      child = spawn(process.execPath, ['-e', `
        process.on('message', (command) => {
          if (command === 'exit') { setTimeout(() => process.exit(0), 175); return; }
          process.title = 'fixture without launch arguments';
          process.send('changed');
        });
        setInterval(() => {}, 60000);
      `, '--', `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, marker],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      exited = once(child, 'exit');
      await once(child, 'spawn');
      journal.started(id, inspectProcess(child.pid));
    } finally { journal.close(); }

    supervisor = createSupervisor({ tickMs: 60_000, now: () => time });
    manager = await createChromeManager({ root, supervisor });
    if (reason === 'expired while offline') {
      assert.deepEqual(supervisor.status(), [], 'first inventory must not expose the expired browser');
      assert.equal(inspectProcess(child.pid), null);
      assert(existsSync(userDataDir), 'expiry retains the reusable clone');
      if (tempDir) assert(!existsSync(tempDir));
      const recovered = await openLaunchJournal(root);
      try { assert.deepEqual(recovered.list(), []); }
      finally { recovered.close(); }
      return;
    }
    assert.deepEqual(supervisor.status().map((entry) => entry.id), [id], 'a live anchor protects even an old browser');
    if (owner) {
      assert.equal(manager.select(id, id), id);
      owner.kill('SIGKILL');
      await ownerExited;
      assert(inspectProcess(child.pid), 'the browser still lives before the sweep');
      assert.throws(() => manager.select(id, id), /Session anchor has exited/);
      await assert.rejects(manager.endpoint(id), /Session anchor has exited/);
      await supervisor.sweep();
      await exited;
      assert.deepEqual(supervisor.status(), []);
      assert(existsSync(userDataDir), 'anchor cleanup retains the clone');
      return;
    }
    if (reason === 'launch arguments disappear') {
      const changed = once(child, 'message');
      child.send('change');
      assert.equal((await changed)[0], 'changed');
      await assert.rejects(manager.stopSession(id), (error) => {
        assert.equal(error.errors?.[0]?.code, 'ERR_LAUNCH_ARGUMENTS');
        return true;
      });
      assert(inspectProcess(child.pid), 'the mismatched process must not be signaled');
      assert(existsSync(userDataDir));
      const retained = await openLaunchJournal(root);
      try { assert.equal(retained.list()[0]?.stopping, true); }
      finally { retained.close(); }
      child.send('exit');
      await manager.stopSession(id);
      assert.deepEqual(await exited, [0, null], 'cleanup waits for normal exit without signaling');
      assert.deepEqual(supervisor.status(), []);
      assert(existsSync(userDataDir));
      if (tempDir) assert(!existsSync(tempDir));
      return;
    }
    if (reason === 'plain') {
      stallProbe = true;
      const controller = new AbortController();
      const disconnect = new Error('fixture client disconnected');
      const rejected = assert.rejects(manager.endpoint(id, { signal: controller.signal }), (error) => error === disconnect);
      await probeEntered.promise;
      assert.equal(supervisor.status()[0].busy, 1);
      controller.abort(disconnect);
      await rejected;
      assert.equal(supervisor.status()[0].busy, 0, 'canceled probe releases the activity hold');
      stallProbe = false;
    }
    const signalProcess = process.kill;
    deny = test.mock.method(process, 'kill', (pid, signal) => {
      if (pid === child.pid && ['SIGTERM', 'SIGKILL'].includes(signal)) {
        throw Object.assign(new Error('fixture signal denied'), { code: 'EPERM' });
      }
      return signalProcess(pid, signal);
    });
    const daemonShutdown = reason === 'daemon shutdown';
    const finalizerSession = daemonShutdown ? supervisor.open({ idleMs: null }) : id;
    await supervisor.allocate(finalizerSession, daemonShutdown ? 'pool' : 'recorder', async () => ({ async close() {
      const duringFinalization = await openLaunchJournal(root);
      try {
        const [launch] = duringFinalization.list();
        assert.equal(launch.stopping, true, 'stop must be durable before pool or recorder finalization');
        assert.equal(launch.clean === true, clean);
      } finally { duringFinalization.close(); }
    } }));
    time = 2 * 60 * 60_000;
    const stopping = daemonShutdown ? supervisor.shutdown() :
      reason === 'unanchored expiry' ? supervisor.sweep() : manager.stopSession(id, { clean });
    await assert.rejects(stopping, (error) => {
      assert(error instanceof AggregateError);
      const failure = daemonShutdown || reason === 'unanchored expiry' ? error.errors[0] : error;
      assert.deepEqual(failure.errors.map(({ code }) => code), ['EPERM']);
      return true;
    });
    assert(inspectProcess(child.pid), 'fixture must still be live');
    assert(existsSync(userDataDir));
    if (tempDir) assert(existsSync(tempDir));
    assert.equal(supervisor.status()[0].closing, true);
    await manager.close();
    manager = null;
    deny.mock.restore();
    deny = null;

    const interrupted = await openLaunchJournal(root);
    try {
      const [launch] = interrupted.list();
      assert.equal(launch.stopping, true);
      assert.equal(launch.clean === true, clean);
    } finally { interrupted.close(); }

    // Recovery must finish the journaled stop without a second client request.
    supervisor = createSupervisor({ tickMs: 60_000 });
    manager = await createChromeManager({ root, supervisor });
    await exited;
    assert.deepEqual(supervisor.status(), []);
    assert.equal(existsSync(userDataDir), !clean);
    if (tempDir) assert(!existsSync(tempDir));
    await manager.close();
    manager = null;
    const recovered = await openLaunchJournal(root);
    try { assert.deepEqual(recovered.list(), []); }
    finally { recovered.close(); }
  } finally {
    deny?.mock.restore();
    if (owner && owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    await ownerExited;
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    if (manager) {
      try { await supervisor.shutdown(); }
      finally { await manager.close(); }
    }
    await new Promise((resolve) => listener.close(resolve));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
