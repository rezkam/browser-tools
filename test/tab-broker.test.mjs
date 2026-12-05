import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { browserToolsChromeBin, connectLeasedTab, listeningPidsForPort } from '../scripts/browser-control.mjs';
import { inspectProcess } from '../scripts/supervisor-process.mjs';
import { leaseTab, serveTabs, serveTabTransport } from '../scripts/tab-broker.mjs';
import { createChromeManager } from '../scripts/supervisor-chrome.mjs';
import { createSupervisorPool } from '../scripts/supervisor-pool.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { chromeSessionEnv, supervisorRequest, supervisorSocketPath } from '../scripts/supervisor-ipc.mjs';

const chromeBin = process.env.BROWSER_TOOLS_CHROME_BIN || browserToolsChromeBin();
const skip = existsSync(chromeBin) ? false : `no Chrome at ${chromeBin}; set BROWSER_TOOLS_CHROME_BIN`;
async function broker(t, { sampleSeconds, ...options } = {}) {
  const root = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'bt-pool-test-')));
  const supervisor = createSupervisor();
  const chrome = await createChromeManager({ root, supervisor });
  t.after(async () => {
    await supervisor.shutdown();
    await chrome.close();
    rmSync(root, { force: true, recursive: true });
  });
  const lines = [];
  const pool = createSupervisorPool({ supervisor, chrome, sampleSeconds, log: (line) => lines.push(line) });
  const { id, url } = await pool.serve({ headless: true, env: chromeSessionEnv(), ...options }, new AbortController().signal);
  return { url, lines, get cdpPort() { return pool.cdpPort; }, close: () => pool.stop(id) };
}

test('public broker SDK registers with the shared daemon without launching until a lease', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-pool-sdk-'));
  const previous = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = root;
  const socket = supervisorSocketPath();
  t.after(async () => {
    try { await supervisorRequest(socket, 'daemon.stop').catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
    finally {
      if (previous === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
      else process.env.BROWSER_TOOLS_CACHE_DIR = previous;
      rmSync(root, { force: true, recursive: true });
    }
  });
  const served = await serveTabs({ headless: true });
  try {
    const status = await supervisorRequest(socket, 'daemon.status');
    assert.deepEqual(status.pool, { tabs: 0, waiting: 0, running: false });
    assert.deepEqual(status.sessions.flatMap(({ resources }) => resources.map(({ kind }) => kind)), ['pool']);
    await assert.rejects(serveTabs({ headless: true }), /pool capacity reached/);
  } finally { await served.close(); await served.closed; }
  assert.equal((await supervisorRequest(socket, 'daemon.status')).pool, null);
});

const leasedPage = connectLeasedTab;

function settled(promise) {
  return Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 300))]);
}

test('failed Chrome spawn rejects the lease, permits retry, and can shut down', { timeout: 3000 }, async (t) => {
  const served = await serveTabTransport({ launchManagedChrome: () => { throw new Error('fixture launch ENOENT'); }, log: () => {} });
  t.after(() => served.close());
  await assert.rejects(leaseTab(served.url), /ENOENT/);
  await assert.rejects(leaseTab(served.url), /ENOENT/);
  await served.close();
});

test('an exited Chrome ends its lease and a new lease restarts Chrome', { skip }, async (t) => {
  const { url } = await broker(t, { maxTabs: 1 });
  const first = await leaseTab(url);
  const browser = await puppeteer.connect({ browserWSEndpoint: first.cdpUrl });
  await browser.close();
  assert.equal(await first.ended, 'error');
  const retry = await leaseTab(url);
  assert.notEqual(retry.cdpUrl, first.cdpUrl);
  retry.release();
});

test('a lease beyond the tab limit waits until a tab is released', { skip }, async (t) => {
  const { url } = await broker(t, { maxTabs: 2 });
  const first = await leaseTab(url, { client: 'first' });
  const second = await leaseTab(url, { client: 'second' });
  const third = leaseTab(url, { client: 'third' });
  assert.equal(await settled(third), false);
  first.release();
  const granted = await third;
  assert.ok(granted.targetId);
  second.release();
  granted.release();
});

test('a tab held past its time limit is closed and its lease ends', { skip }, async (t) => {
  const { url, lines } = await broker(t, { maxTabs: 1, tabSeconds: 1 });
  const lease = await leaseTab(url, { client: 'slow' });
  const { browser, page } = await leasedPage(lease);
  t.after(() => browser.disconnect());
  assert.equal(await lease.ended, 'expired');
  await assert.rejects(page.evaluate(() => 1));
  const next = await leaseTab(url, { client: 'next' });
  next.release();
  assert.ok(lines.some((line) => line.event === 'tab_lease' && line.client === 'slow' && line.ended === 'expired'));
});

test('a client that exits without releasing frees its tab', { skip }, async (t) => {
  const { url } = await broker(t, { maxTabs: 1 });
  const module = fileURLToPath(new URL('../scripts/tab-broker.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '-e',
    `const { leaseTab } = await import(${JSON.stringify(module)}); await leaseTab(${JSON.stringify(url)}, { client: 'child' }); console.log('leased'); process.exit(0);`,
  ], { timeout: 30_000 });
  assert.match(stdout, /\bleased\b/);
  const lease = await leaseTab(url, { client: 'after-exit' });
  lease.release();
});

test('tabs do not share cookies', { skip }, async (t) => {
  const { url } = await broker(t);
  const a = await leaseTab(url, { client: 'a' });
  const b = await leaseTab(url, { client: 'b' });
  const pa = await leasedPage(a);
  const pb = await leasedPage(b);
  t.after(() => {
    pa.browser.disconnect();
    pb.browser.disconnect();
    a.release();
    b.release();
  });
  await pa.page.setCookie({ name: 'account', value: 'one', domain: 'example.com', path: '/' });
  assert.equal((await pa.page.cookies('https://example.com/')).length, 1);
  assert.deepEqual(await pb.page.cookies('https://example.com/'), []);
});

test('with a proxy, every request goes through it, loopback included', { skip }, async (t) => {
  const seen = [];
  const proxy = createServer((request, response) => {
    seen.push(request.url);
    response.writeHead(403).end();
  });
  proxy.on('connect', (request, socket) => {
    seen.push(request.url);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const served = await broker(t, { proxyServer: `http://127.0.0.1:${proxy.address().port}` });
  const lease = await leaseTab(served.url, { client: 'guarded' });
  const cdpPort = served.cdpPort;
  const { browser, page } = await leasedPage(lease);
  t.after(() => {
    browser.disconnect();
    lease.release();
  });
  await page.goto(`http://127.0.0.1:${cdpPort}/json/version`).catch(() => null);
  await page.goto('https://example.com/').catch(() => null);
  assert.ok(seen.some((target) => target.includes(`127.0.0.1:${cdpPort}`)), `proxy saw ${seen.join(', ')}`);
  assert.ok(seen.some((target) => target.startsWith('example.com:443')), `proxy saw ${seen.join(', ')}`);
});

test('the broker reports Chrome memory and its tabs', { skip: skip || (process.platform !== 'linux' && 'memory is read from /proc') }, async (t) => {
  const { url, lines } = await broker(t, { sampleSeconds: 0.2 });
  const lease = await leaseTab(url, { client: 'sampled' });
  await new Promise((resolve) => setTimeout(resolve, 600));
  lease.release();
  const sample = lines.find((line) => line.event === 'browser_memory' && line.tabs === 1);
  assert.ok(sample, JSON.stringify(lines));
  assert.ok(sample.pss_mib.browser > 0);
  assert.ok(sample.processes > 1);
});

test('the broker stops its Chrome when closed', { skip }, async (t) => {
  const served = await broker(t);
  const lease = await leaseTab(served.url, { client: 'last' });
  lease.release();
  const port = served.cdpPort;
  await served.close();
  const reachable = await new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
  assert.equal(reachable, false);
});

test('with a proxy, WebRTC cannot send UDP around it', { skip }, async (t) => {
  const { createSocket } = await import('node:dgram');
  const listener = createSocket('udp4');
  const received = [];
  listener.on('message', (message) => received.push(message));
  await new Promise((resolve) => listener.bind(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const proxy = createServer((request, response) => response.writeHead(403).end());
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const served = await broker(t, { proxyServer: `http://127.0.0.1:${proxy.address().port}` });
  const lease = await leaseTab(served.url, { client: 'webrtc' });
  const { browser, page } = await leasedPage(lease);
  t.after(() => {
    browser.disconnect();
    lease.release();
  });
  await page.evaluate(async (port) => {
    const peer = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
    peer.createDataChannel('probe');
    await peer.setLocalDescription(await peer.createOffer());
  }, listener.address().port);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual(received, []);
});

test('the pool launches the Chrome its client resolved, without a sandbox when asked', { skip }, async (t) => {
  // The daemon's own environment names no usable Chrome; only the client's path can work.
  const previous = process.env.BROWSER_TOOLS_CHROME_BIN;
  process.env.BROWSER_TOOLS_CHROME_BIN = join(tmpdir(), 'no-such-chrome');
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSER_TOOLS_CHROME_BIN;
    else process.env.BROWSER_TOOLS_CHROME_BIN = previous;
  });
  const served = await broker(t, { chromeBin, noSandbox: true });
  const lease = await leaseTab(served.url);
  try {
    const { browser, page } = await leasedPage(lease);
    try {
      await page.goto('data:text/html,<p id=v>served</p>');
      assert.equal(await page.$eval('#v', (node) => node.textContent), 'served');
    } finally { await browser.disconnect(); }
    const [pid] = listeningPidsForPort(served.cdpPort);
    assert.match(inspectProcess(pid).command, / --no-sandbox( |$)/);
  } finally { lease.release(); await served.close(); }
});

test('the pool refuses a relative Chrome path and a non-boolean sandbox option', async () => {
  const pool = createSupervisorPool({ supervisor: createSupervisor(), chrome: {}, log: () => {} });
  const signal = new AbortController().signal;
  await assert.rejects(pool.serve({ chromeBin: 'chrome' }, signal), /absolute Chrome path/);
  await assert.rejects(pool.serve({ noSandbox: 'yes' }, signal), /no-sandbox/);
});

test('a served pool reports its tab leases to the client holding it', { skip }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-pool-log-'));
  const previous = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = root;
  const socket = supervisorSocketPath();
  t.after(async () => {
    try { await supervisorRequest(socket, 'daemon.stop', {}, { timeoutMs: 65_000 }).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
    finally {
      if (previous === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
      else process.env.BROWSER_TOOLS_CACHE_DIR = previous;
      rmSync(root, { force: true, recursive: true });
    }
  });
  const lines = [];
  const leased = Promise.withResolvers();
  const served = await serveTabs({ headless: true, onLog: (line) => {
    lines.push(line);
    if (line.event === 'tab_lease') leased.resolve(line);
  } });
  try {
    const lease = await leaseTab(served.url, { client: 'log-check' });
    lease.release();
    const line = await Promise.race([leased.promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`no tab_lease line in ${JSON.stringify(lines)}`)), 15_000))]);
    assert.match(JSON.stringify(line), /log-check/);
  } finally { await served.close(); await served.closed; }
});
