import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { encodeFrame, openSupervisorRequest, protocolVersion, readFrame, streamSupervisorRequest, supervisorLockPath, supervisorRequest, supervisorSocketPath, supervisorStateRoot } from '../scripts/supervisor-ipc.mjs';
import { listenSupervisor } from '../scripts/supervisor-server.mjs';
import { ensureSupervisor } from '../scripts/supervisor-startup.mjs';
import { claimSupervisorPidFile, supervisorOwnerMayBeAlive, supervisorPidPath } from '../scripts/supervisor-pidfile.mjs';
import { inspectProcess } from '../scripts/supervisor-process.mjs';

const bin = fileURLToPath(new URL('../bin/browser-tools.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync('/tmp/bt-ipc-');
  const env = { ...process.env, XDG_RUNTIME_DIR: root, BROWSER_TOOLS_CACHE_DIR: root };
  const path = supervisorSocketPath({ env });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return { root, env, path };
}

test('state-root defaults follow the native platform and explicit overrides', (t) => {
  const root = realpathSync(fixture(t).root);
  const options = { home: root, platform: 'linux' };
  assert.equal(supervisorStateRoot({ ...options, env: {} }), join(root, '.local', 'state', 'browser-tools'));
  assert.equal(supervisorStateRoot({ ...options, env: { XDG_STATE_HOME: 'relative' } }), join(root, '.local', 'state', 'browser-tools'));
  const xdg = join(root, 'xdg-state');
  const env = { XDG_STATE_HOME: xdg };
  assert.equal(supervisorStateRoot({ ...options, env }), join(xdg, 'browser-tools'));
  assert.equal(supervisorStateRoot({ ...options, env, platform: 'darwin' }), join(root, 'Library', 'Application Support', 'browser-tools'));
  for (const platform of ['darwin', 'linux']) {
    assert.equal(supervisorStateRoot({ home: root, platform, env: { ...env, BROWSER_TOOLS_CACHE_DIR: root } }), root);
  }
});

test('isolated roots get distinct short socket paths, including on macOS', (t) => {
  const { root, env, path } = fixture(t);
  assert.notEqual(path, supervisorSocketPath({ env: { ...env, BROWSER_TOOLS_CACHE_DIR: join(root, 'other') } }));
  assert(Buffer.byteLength(supervisorSocketPath({ env, platform: 'darwin', home: '/'.padEnd(180, 'x') })) <= 103);
  assert.equal(path, supervisorSocketPath({ env: { ...env, XDG_RUNTIME_DIR: '/nonexistent' } }));
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  assert.equal(supervisorSocketPath({ env: { ...env, BROWSER_TOOLS_CACHE_DIR: join(root, 'new') } }),
    supervisorSocketPath({ env: { ...env, BROWSER_TOOLS_CACHE_DIR: join(alias, 'new') } }));
});

test('ten simultaneous listeners cannot replace the bound supervisor', async (t) => {
  const { path } = fixture(t);
  const supervisor = createSupervisor();
  const candidates = await Promise.allSettled(Array.from({ length: 10 }, () => listenSupervisor({ path, supervisor })));
  const winners = candidates.filter(({ status }) => status === 'fulfilled');
  for (const { value } of winners) t.after(() => value.stop());
  assert.equal(winners.length, 1);
  assert(candidates.filter(({ status }) => status === 'rejected').every(({ reason }) => reason.code === 'EADDRINUSE'));
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await supervisorRequest(path, 'daemon.status'), { pid: process.pid, version: protocolVersion, sessions: [] });
  assert.deepEqual(await supervisorRequest(path, 'daemon.stop'), { stopped: true });
  await winners[0].value.closed;
  assert.equal(existsSync(path), false);
});

test('concurrent daemon.stop callers receive individual acknowledgments after teardown', { timeout: 5000 }, async (t) => {
  const { path } = fixture(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  const daemon = await listenSupervisor({ path, supervisor: {
    status: () => [], async shutdown() { calls++; entered.resolve(); await finish.promise; },
  } });
  try {
    const first = supervisorRequest(path, 'daemon.stop');
    void first.catch(() => {});
    await entered.promise;
    const second = supervisorRequest(path, 'daemon.stop');
    void second.catch(() => {});
    // Let the server process the second frame while teardown remains pending.
    await delay(50);
    finish.resolve();
    assert.deepEqual(await Promise.all([first, second]), [{ stopped: true }, { stopped: true }]);
    assert.equal(calls, 1);
    await daemon.closed;
  } finally { finish.resolve(); await daemon.stop(); }
});

test('readiness and streaming work when the inventory exceeds one frame, without refreshing activity', async (t) => {
  const { path } = fixture(t);
  let time = 0;
  const supervisor = createSupervisor({ autoSweep: false, now: () => time });
  const ids = [supervisor.open(), supervisor.open()];
  const padding = 'é'.repeat(300_000);
  let inventoryCalls = 0;
  const daemon = await listenSupervisor({ path, supervisor, sessionInventory(items) {
    inventoryCalls++;
    return items.map((item) => ({ ...item, padding }));
  } });
  try {
    time = 100;
    assert.deepEqual(await ensureSupervisor(path), { pid: process.pid, version: protocolVersion });
    assert.equal(inventoryCalls, 0, 'readiness must not build the session inventory');
    await assert.rejects(supervisorRequest(path, 'daemon.status'), /frame too large/);
    const received = [];
    const terminal = await streamSupervisorRequest(path, 'daemon.statusStream', {}, { onItem: (item) => received.push(item) });
    assert.deepEqual(terminal, { count: 2 });
    assert.deepEqual(received.map(({ id, idleForMs }) => [id, idleForMs]), ids.map((id) => [id, 100]));
    assert(received.every((item) => item.padding === padding));
  } finally { await daemon.stop(); await daemon.closed; }
});

test('stream reader handles coalesced frames and rejects premature EOF', async (t) => {
  const { path } = fixture(t);
  const server = createServer(async (socket) => {
    const { id, args } = await readFrame(socket);
    const item = (result) => encodeFrame({ id, ok: true, more: true, result });
    socket.end(item('first') + item('second') + (args.truncated ? '' : encodeFrame({ id, ok: true, result: { count: 2 } })));
  });
  server.listen(path);
  await once(server, 'listening');
  try {
    for (const truncated of [false, true]) {
      const received = [];
      const request = streamSupervisorRequest(path, 'fixture', { truncated }, { onItem: (item) => received.push(item) });
      if (truncated) await assert.rejects(request, /before terminal frame/);
      else assert.deepEqual(await request, { count: 2 });
      assert.deepEqual(received, ['first', 'second']);
    }
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('protocol rejects a version mismatch without dispatching and remains usable', async (t) => {
  const { path } = fixture(t);
  let calls = 0;
  const daemon = await listenSupervisor({ path, supervisor: createSupervisor(), dispatch: (_cmd, args) => { calls++; return args; } });
  t.after(() => daemon.stop());
  const socket = createConnection(path);
  t.after(() => socket.destroy());
  const frame = readFrame(socket);
  const request = encodeFrame({ id: 'mismatch', version: protocolVersion + 1, cmd: 'echo', args: {} });
  socket.write(request.slice(0, 5));
  await delay(5);
  socket.write(request.slice(5));
  assert.deepEqual(await frame, { id: 'mismatch', ok: false, error: 'Unsupported supervisor protocol version' });
  assert.equal(calls, 0);
  assert.deepEqual(await supervisorRequest(path, 'echo', { text: '日本語' }), { text: '日本語' });
  assert.equal(calls, 1);
});

test('an open attach connection prevents idle reaping until it disconnects', { timeout: 5000 }, async (t) => {
  const { path } = fixture(t);
  let time = 0;
  const supervisor = createSupervisor({ now: () => time, tickMs: 60_000 });
  const id = supervisor.open({ idleMs: 100 });
  const daemon = await listenSupervisor({ path, supervisor, dispatch: (command) => {
    assert.equal(command, 'browser.endpoint');
    return 'endpoint';
  } });
  t.after(() => daemon.stop());
  const { result, socket } = await openSupervisorRequest(path, 'browser.attach', { id });
  t.after(() => socket.destroy());
  assert.equal(result, 'endpoint');
  time = 200;
  await supervisor.sweep();
  assert.equal(supervisor.status()[0].busy, 1);
  socket.destroy();
  while (supervisor.status()[0].busy) await delay(10);
  time = 299;
  await supervisor.sweep();
  assert.equal(supervisor.status().length, 1);
  time = 300;
  await supervisor.sweep();
  assert.deepEqual(supervisor.status(), []);
});

test('an empty daemon exits without receiving another command', async (t) => {
  const { path } = fixture(t);
  const daemon = await listenSupervisor({ path, supervisor: createSupervisor(), emptyMs: 10 });
  const deadline = AbortSignal.timeout(2000);
  await Promise.race([daemon.closed, once(deadline, 'abort').then(() => assert.fail('Daemon did not exit'))]);
  assert.equal(existsSync(path), false);
});

test('requests defer empty-daemon shutdown while in flight without resetting the empty clock', { timeout: 5000 }, async (t) => {
  const { path } = fixture(t);
  let time = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const daemon = await listenSupervisor({ path, supervisor: createSupervisor(), emptyMs: 20, now: () => time,
    async dispatch() { entered.resolve(); await finish.promise; return 'finished'; },
  });
  try {
    time = 10;
    await supervisorRequest(path, 'daemon.status');
    const request = supervisorRequest(path, 'fixture.wait');
    void request.catch(() => {});
    await entered.promise;
    time = 20;
    await delay(50);
    assert(existsSync(path), 'never shut down with an in-flight request');
    finish.resolve();
    assert.equal(await request, 'finished');
    const watchdog = delay(500, undefined, { ref: false }).then(() => assert.fail('Requests reset the empty clock'));
    await Promise.race([daemon.closed, watchdog]);
  } finally { finish.resolve(); await daemon.stop(); await daemon.closed; }
});

test('CLI status and stop reach a separate foreground daemon process', async (t) => {
  const { env, path } = fixture(t);
  const server = spawn(process.execPath, ['--experimental-sqlite', bin, 'daemon', 'run'], { env, stdio: 'ignore' });
  const exited = once(server, 'exit');
  t.after(async () => { server.kill(); await exited; });
  const deadline = Date.now() + 3000;
  while (!existsSync(path) && server.exitCode === null && Date.now() < deadline) await delay(10);
  assert(existsSync(path), 'daemon did not bind');
  async function cli(command) {
    const child = spawn(process.execPath, [bin, 'daemon', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { error += data; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, error);
    return JSON.parse(output);
  }
  assert.equal((await cli('status')).pid, server.pid);
  assert.deepEqual(await cli('stop'), { stopped: true });
  assert.deepEqual(await exited, [0, null]);
  assert(!existsSync(supervisorPidPath(path)), 'graceful exit removes owner record');
  rmSync(supervisorLockPath(path, 'owner'), { force: true });
});

test('PID ownership fails closed for live identity and replaces a reused PID or incomplete record', (t) => {
  const { path } = fixture(t);
  const file = supervisorPidPath(path);
  t.after(() => rmSync(file, { force: true }));
  const identity = inspectProcess(process.pid).startIdentity;
  for (const payload of ['', JSON.stringify({ pid: process.pid, startIdentity: `${identity}-different` })]) {
    writeFileSync(file, payload, { mode: 0o600 });
    assert.equal(supervisorOwnerMayBeAlive(path), false);
    const release = claimSupervisorPidFile(path);
    try {
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: process.pid, startIdentity: identity });
      assert.equal(lstatSync(file).mode & 0o777, 0o600);
      assert.equal(supervisorOwnerMayBeAlive(path), true);
      assert.equal(claimSupervisorPidFile(path), null);
    } finally { release(); }
    assert(!existsSync(file));
  }
});

test('a live PID file prevents a foreground daemon from binding a socket', { timeout: 5000 }, async (t) => {
  const { env, path } = fixture(t);
  const release = claimSupervisorPidFile(path);
  try {
    const child = spawn(process.execPath, ['--experimental-sqlite', bin, 'daemon', 'run'], { env, stdio: 'ignore' });
    assert.deepEqual(await once(child, 'exit'), [75, null]);
    assert(!existsSync(path));
    assert.equal(supervisorOwnerMayBeAlive(path), true);
  } finally {
    release();
    rmSync(supervisorLockPath(path, 'owner'), { force: true });
  }
});

test('daemon status and stop do not spawn on a fresh state root', async (t) => {
  const { env, path } = fixture(t);
  for (const command of ['status', 'stop']) {
    const child = spawn(process.execPath, [bin, 'daemon', command], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    assert.deepEqual(await once(child, 'close'), [1, null]);
    assert.match(stderr, /ENOENT/);
    assert(!existsSync(path));
    assert(!existsSync(supervisorPidPath(path)));
  }
});

test('ten independent starter processes converge and a replacement recovers the crash socket and PID file', { timeout: 15_000 }, async (t) => {
  const { env, path } = fixture(t);
  async function cli(command) {
    const child = spawn(process.execPath, [bin, 'daemon', command], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { error += data; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, error);
    return JSON.parse(output);
  }
  try {
    const starters = await Promise.all(Array.from({ length: 10 }, () => cli('start')));
    assert.equal(new Set(starters.map(({ pid }) => pid)).size, 1);
    const original = starters[0].pid;
    const file = supervisorPidPath(path);
    const originalOwner = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(originalOwner, { pid: original, startIdentity: inspectProcess(original).startIdentity });
    assert.equal((await supervisorRequest(path, 'daemon.status')).pid, original);
    process.kill(original, 'SIGKILL');
    const deadline = Date.now() + 2000;
    for (;;) {
      try { await supervisorRequest(path, 'daemon.status'); }
      catch (error) { if (error.code === 'ECONNREFUSED') break; }
      assert(Date.now() < deadline, 'daemon did not leave a stale socket');
      await delay(10);
    }
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), originalOwner, 'SIGKILL leaves the original record');
    const replacement = await cli('start');
    assert.notEqual(replacement.pid, original);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: replacement.pid, startIdentity: inspectProcess(replacement.pid).startIdentity });
    assert.equal((await cli('status')).pid, replacement.pid);
    await cli('stop');
  } finally {
    await supervisorRequest(path, 'daemon.stop').catch(() => {});
    const deadline = Date.now() + 2000;
    while (existsSync(path) && Date.now() < deadline) await delay(10);
    if (!existsSync(path)) {
      for (const role of ['owner', 'startup']) rmSync(supervisorLockPath(path, role), { force: true });
      rmSync(supervisorPidPath(path), { force: true });
    }
  }
});
