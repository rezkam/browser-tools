import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
import { createSupervisorPool, poolKey } from '../scripts/supervisor-pool.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { chromeSessionEnv, supervisorRequest, supervisorSocketPath } from '../scripts/supervisor-ipc.mjs';

const chromeBin = process.env.BROWSER_TOOLS_CHROME_BIN || browserToolsChromeBin();
const skip = existsSync(chromeBin) ? false : `no Chrome at ${chromeBin}; set BROWSER_TOOLS_CHROME_BIN`;
// A daemon's pool on a private state root. Browser slots are per user, so each test gets its own
// slot directory and cannot be held up by browsers other tests or apps are running.
async function supervisedPool(t, { sampleSeconds, log } = {}) {
  const root = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), 'bt-pool-test-')));
  const supervisor = createSupervisor();
  const launches = [];
  const manager = await createChromeManager({ root, supervisor, slotDirectory: root });
  const chrome = { ...manager, start: (args, signal) => { launches.push(args); return manager.start(args, signal); } };
  t.after(async () => {
    await supervisor.shutdown();
    await manager.close();
    rmSync(root, { force: true, recursive: true });
  });
  return { pool: createSupervisorPool({ supervisor, chrome, sampleSeconds, log }), launches };
}

async function broker(t, { sampleSeconds, ...options } = {}) {
  const lines = [];
  const { pool } = await supervisedPool(t, { sampleSeconds, log: (line) => lines.push(line) });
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
    // A second client with the same settings joins the pool instead of failing.
    const second = await serveTabs({ headless: true });
    try {
      assert.deepEqual((await supervisorRequest(socket, 'daemon.status')).sessions.flatMap(({ resources }) => resources.map(({ kind }) => kind)), ['pool']);
      const lease = await leaseTab(second.url, { client: 'second' });
      lease.release();
    } finally { await second.close(); await second.closed; }
    // Disposing the released tab's context finishes after the release.
    let pool;
    for (let attempt = 0; attempt < 100; attempt++) {
      pool = (await supervisorRequest(socket, 'daemon.status')).pool;
      if (pool.tabs === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(pool, { tabs: 0, waiting: 0, running: true });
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

test('a pool key separates every launch setting but ignores variables Chrome does not use', () => {
  const base = { chromeBin: '/opt/chrome', headless: true, noSandbox: false, proxyServer: null, maxTabs: 4, tabSeconds: 120, port: 0,
    env: { HOME: '/fixture/home', PATH: '/usr/bin', TZ: 'UTC', LANG: 'C.UTF-8' } };
  const key = poolKey(base);
  assert.equal(poolKey({ ...base, env: { ...base.env, PATH: '/other/bin', SHELL: '/bin/zsh', TMPDIR: '/var/tmp' } }), key);
  assert.equal(poolKey({ ...base, env: { ...base.env, DISPLAY: ':1' } }), key, 'a headless Chrome draws nothing');
  for (const changed of [
    { noSandbox: true }, { headless: false }, { proxyServer: 'http://127.0.0.1:3128' }, { chromeBin: '/opt/other' },
    { maxTabs: 2 }, { tabSeconds: 60 }, { port: 9500 },
    { env: { ...base.env, HTTPS_PROXY: 'http://127.0.0.1:3128' } }, { env: { ...base.env, TZ: 'Europe/Berlin' } },
    { env: { ...base.env, LC_ALL: 'de_DE.UTF-8' } },
  ]) assert.notEqual(poolKey({ ...base, ...changed }), key, JSON.stringify(changed));
  const headed = { ...base, headless: false };
  assert.notEqual(poolKey({ ...headed, env: { ...base.env, DISPLAY: ':1' } }), poolKey({ ...headed, env: { ...base.env, DISPLAY: ':2' } }));
});

test('ten requests from three clients with the same settings share one Chrome within its tab cap', { skip }, async (t) => {
  const { pool, launches } = await supervisedPool(t);
  const options = { headless: true, env: chromeSessionEnv(), chromeBin, maxTabs: 4 };
  const clients = [];
  for (let index = 0; index < 3; index++) clients.push(await pool.serve(options, new AbortController().signal));
  assert.deepEqual(clients.map(({ members }) => members), [1, 2, 3]);
  assert.equal(new Set(clients.map(({ url }) => url)).size, 3);
  let peak = 0;
  const sampler = setInterval(() => { peak = Math.max(peak, pool.status()?.tabs ?? 0); }, 5);
  t.after(() => clearInterval(sampler));
  const cdpUrls = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    const lease = await leaseTab(clients[index % 3].url, { client: `request-${index}` });
    peak = Math.max(peak, pool.status().tabs);
    await new Promise((resolve) => setTimeout(resolve, 100));
    lease.release();
    return lease.cdpUrl;
  }));
  assert.equal(new Set(cdpUrls).size, 1, 'every tab came from one Chrome');
  assert.equal(launches.length, 1);
  assert.ok(peak <= 4 && peak >= 2, `peak tabs ${peak}`);
  assert.deepEqual(pool.inventory().map(({ members, headless, proxied }) => ({ members, headless, proxied })),
    [{ members: 3, headless: true, proxied: false }]);
  for (const { id } of clients) await pool.stop(id);
  assert.equal(pool.status(), null);
});

test('clients with a different proxy or sandbox setting get a Chrome of their own', { skip }, async (t) => {
  const { pool, launches } = await supervisedPool(t);
  const signal = new AbortController().signal;
  const plain = await pool.serve({ headless: true, env: chromeSessionEnv(), chromeBin }, signal);
  const proxied = await pool.serve({ headless: true, env: chromeSessionEnv(), chromeBin, proxyServer: 'http://127.0.0.1:9' }, signal);
  const sandboxOff = await pool.serve({ headless: true, env: chromeSessionEnv(), chromeBin, noSandbox: true }, signal);
  assert.deepEqual([plain, proxied, sandboxOff].map(({ members }) => members), [1, 1, 1]);
  const leases = await Promise.all([plain, proxied, sandboxOff].map(({ url }) => leaseTab(url)));
  try {
    assert.equal(new Set(leases.map(({ cdpUrl }) => cdpUrl)).size, 3);
    assert.equal(launches.length, 3);
    const args = launches.map(({ extraArgs }) => extraArgs);
    assert.equal(args.filter((list) => list.some((arg) => arg.startsWith('--proxy-server='))).length, 1);
    assert.ok(args[1].includes('--proxy-server=http://127.0.0.1:9'));
    assert.equal(args.filter((list) => list.includes('--no-sandbox')).length, 1);
    assert.ok(args[2].includes('--no-sandbox'));
    assert.deepEqual(pool.inventory().map(({ proxied: viaProxy }) => viaProxy).sort(), [false, false, true]);
  } finally { for (const lease of leases) lease.release(); }
});

test('a client that leaves ends only its own tabs, and the last one stops the shared Chrome', { skip }, async (t) => {
  const { pool } = await supervisedPool(t);
  const options = { headless: true, env: chromeSessionEnv(), chromeBin };
  const leaving = await pool.serve(options, new AbortController().signal);
  const stayingAbort = new AbortController();
  const staying = await pool.serve(options, stayingAbort.signal);
  const gone = await leaseTab(leaving.url);
  const kept = await leaseTab(staying.url);
  const pid = listeningPidsForPort(pool.cdpPort)[0];
  await pool.stop(leaving.id);
  assert.equal(await gone.ended, 'closed');
  const { browser, page } = await connectLeasedTab({ cdpUrl: kept.cdpUrl, tabUrl: kept.tabUrl });
  try { assert.equal(await page.evaluate(() => 1 + 1), 2); } finally { await browser.disconnect(); }
  assert.equal(pool.inventory()[0].members, 1);
  // The holding client's connection dropping is a leave, as for a client that exits.
  stayingAbort.abort();
  assert.equal(await kept.ended, 'closed');
  const deadline = Date.now() + 10_000;
  while (pool.status() !== null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pool.status(), null);
  while (inspectProcess(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(inspectProcess(pid), null);
});

// Renderer processes under a Chrome browser process, as the kernel would pick them under memory pressure.
function rendererPids(browserPid) {
  const children = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(name)]);
    } catch {}
  }
  const renderers = [];
  const pending = [browserPid];
  while (pending.length) {
    const pid = pending.pop();
    pending.push(...(children.get(pid) ?? []));
    try {
      // Chromium may rewrite a child's argv into one space-separated string.
      if (/(?:^|[\s\0])--type=renderer(?:[\s\0]|$)/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'))) renderers.push(pid);
    } catch {}
  }
  return renderers;
}

test('a killed renderer is reported to every client with the page it was showing', { skip: skip || (process.platform !== 'linux' && 'renderers are found through /proc') }, async (t) => {
  const lines = [];
  const { pool } = await supervisedPool(t, { log: () => {} });
  const served = await pool.serve({ headless: true, env: chromeSessionEnv(), chromeBin, log: (line) => lines.push(line) }, new AbortController().signal);
  const lease = await leaseTab(served.url);
  try {
    assert.equal(pool.inventory()[0].pages, 1);
    const { browser, page } = await connectLeasedTab({ cdpUrl: lease.cdpUrl, tabUrl: lease.tabUrl });
    try { await page.goto('data:text/html,<title>doomed</title>'); } finally { await browser.disconnect(); }
    const renderers = rendererPids(listeningPidsForPort(pool.cdpPort)[0]);
    assert.ok(renderers.length >= 1, 'the page has a renderer process');
    for (const pid of renderers) process.kill(pid, 'SIGKILL');
    const deadline = Date.now() + 10_000;
    const reported = () => lines.find(({ event, url }) => event === 'renderer_crashed' && url?.startsWith('data:text/html'));
    while (!reported() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const crash = reported();
    assert.ok(crash, `renderer_crashed was reported with the page: ${JSON.stringify(lines.filter(({ event }) => event === 'renderer_crashed'))}`);
    assert.ok(['page', 'tab'].includes(crash.type));
    assert.equal(typeof crash.status, 'string');
  } finally { lease.release(); }
});
