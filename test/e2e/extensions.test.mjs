import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSession, stopSession, connectSession, loadSessionExtension } from '../../scripts/session.mjs';
import { supervisorRequest, supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';
import { loadManagedExtension } from '../../scripts/extensions.mjs';
import { guardBrowserProcesses } from '../helpers/browser-reaper.mjs';

const BIN = fileURLToPath(new URL('../../bin/browser-tools.mjs', import.meta.url));

function cli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 45_000,
    env: { ...process.env, BROWSER_TOOLS_LEGACY: '', BROWSER_TOOLS_SESSION: '', BROWSER_TOOLS_BROWSER: '' } });
}

async function stopFixture(started) {
  try { if (started) await stopSession(started.id, { clean: true }); }
  finally {
    await supervisorRequest(supervisorSocketPath(), 'daemon.stop').catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

function extension(directory, version) {
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Browser Tools extension fixture', version,
    permissions: ['storage', 'declarativeNetRequest'], host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'worker.js' },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['content.js'] }],
  }));
  writeFileSync(join(directory, 'content.js'), `document.documentElement.dataset.extensionVersion=${JSON.stringify(version)};`);
  writeFileSync(join(directory, 'worker.js'), `
    chrome.runtime.onInstalled.addListener(async () => {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: [{
        id: 1, priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'x-browser-tools-extension', operation: 'set', value: ${JSON.stringify(version)} }] },
        condition: { urlFilter: '127.0.0.1', resourceTypes: ['main_frame'] }
      }] });
    });
  `);
}

test('Rebrowser loads and updates a real MV3 extension, retaining settings and applying network rules', { timeout: 120000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-extensions-'));
  guardBrowserProcesses(t, root, { stateRoots: ['cache'] });
  const oldCache = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = join(root, 'cache');
  const directory = join(root, 'extension');
  mkdirSync(directory);
  extension(directory, '1.0.0');
  const headers = [];
  const server = createServer((request, response) => {
    headers.push(request.headers['x-browser-tools-extension']);
    response.end('<title>Extension fixture</title><h1>Extension fixture</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let started;
  let browser;
  try {
    const launched = cli(['start', '--headless', '--extension', directory]);
    assert.equal(launched.status, 0, launched.stderr);
    started = JSON.parse(launched.stdout);
    const [installed] = started.extensions;
    assert.equal(installed.workerVerified, true);
    await assert.rejects(loadManagedExtension({ directory, port: started.port }), /requires a supervised session ID/);
    await assert.rejects(loadManagedExtension({ directory, sessionId: started.id, browserId: 'unknown-browser' }), /does not belong/);
    const confirmed = await loadManagedExtension({ directory, sessionId: started.id, browserId: started.browserId });
    assert.equal(confirmed.id, installed.id);
    assert.equal(confirmed.workerVerified, true);
    assert.match(installed.id, /^[a-p]{32}$/);
    assert.equal(installed.version, '1.0.0');
    browser = await connectSession(started.id);
    const worker = await (await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().includes(installed.id))).worker();
    await worker.evaluate(() => chrome.storage.local.set({ retainedSetting: 'keep-me' }));
    await worker.evaluate(async () => {
      for (let i = 0; i < 100; i++) {
        if ((await chrome.declarativeNetRequest.getSessionRules()).length) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Extension network rules not active');
    });
    const page = await browser.newPage({ background: true });
    const url = 'http://127.0.0.1:' + server.address().port;
    await page.goto(url);
    await page.waitForFunction(() => document.documentElement.dataset.extensionVersion === '1.0.0');
    assert.ok(headers.includes('1.0.0'));
    extension(directory, '1.0.1');
    const update = cli(['extensions', 'update', directory, '--session', started.id]);
    assert.equal(update.status, 0, update.stderr);
    const updated = JSON.parse(update.stdout);
    assert.equal(updated.id, installed.id, 'updates must retain the extension identity');
    assert.equal(updated.version, '1.0.1');
    const nextWorker = await (await browser.waitForTarget(async t => {
      if (t.type() !== 'service_worker' || !t.url().includes(installed.id)) return false;
      try { return await (await t.worker()).evaluate(() => chrome.runtime.getManifest().version === '1.0.1'); }
      catch { return false; }
    })).worker();
    assert.equal(await nextWorker.evaluate(async () => (await chrome.storage.local.get('retainedSetting')).retainedSetting), 'keep-me');
    await nextWorker.evaluate(async () => {
      for (let i = 0; i < 100; i++) {
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        if (rules[0]?.action?.requestHeaders?.[0]?.value === '1.0.1') return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Updated network rules not active');
    });
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.extensionVersion === '1.0.1');
    assert.ok(headers.includes('1.0.1'));
    const plain = await startSession({ headless: true, sessionId: started.id });
    await assert.rejects(loadSessionExtension(plain.id, directory, { browserId: plain.browserId }), /requires a session started/);
  } finally {
    await browser?.disconnect();
    try { await stopFixture(started); }
    finally { await new Promise(resolve => server.close(resolve)); }
    if (oldCache === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = oldCache;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an update whose service worker never starts is reported as a failure', { timeout: 60000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-extension-dead-worker-'));
  guardBrowserProcesses(t, root, { stateRoots: ['cache'] });
  const oldCache = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = join(root, 'cache');
  const directory = join(root, 'extension');
  mkdirSync(directory);
  let started;
  try {
    started = await startSession({ headless: true, extensionDebugging: true });
    extension(directory, '1.0.0');
    writeFileSync(join(directory, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
    assert.equal((await loadSessionExtension(started.id, directory, { timeout: 10000 })).workerVerified, true);
    // Chrome accepts the manifest, but a script that fails to evaluate never becomes a running worker.
    for (const [version, script] of [['1.0.1', 'this is not valid JavaScript ((('], ['1.0.2', 'throw new Error("fails at startup");']]) {
      extension(directory, version);
      writeFileSync(join(directory, 'worker.js'), script);
      await assert.rejects(
        loadSessionExtension(started.id, directory, { timeout: 3000 }),
        new RegExp(`${version.replaceAll('.', '\\.')}.*service worker did not start`),
      );
    }
    extension(directory, '1.0.3');
    assert.equal((await loadSessionExtension(started.id, directory, { timeout: 10000 })).workerVerified, true);
  } finally {
    await stopFixture(started);
    if (oldCache === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = oldCache;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a failed initial extension load cleans up its newly launched browser',{ timeout: 60000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-extension-failure-'));
  guardBrowserProcesses(t, root, { stateRoots: ['cache'] });
  const oldCache = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = join(root, 'cache');
  const directory = join(root, 'extension');
  mkdirSync(directory);
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Broken extension fixture', version: '1.0.0',
    background: { service_worker: 'missing-worker.js' },
  }));
  try {
    const failed = cli(['start', '--headless', '--extension', directory]);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /Extensions\.loadUnpacked/);
    assert.equal(failed.stdout.trim(), '');
    const status = await supervisorRequest(supervisorSocketPath(), 'daemon.status');
    assert.deepEqual(status.sessions, []);
    assert.deepEqual(readdirSync(join(root, 'cache', 'supervisor', 'fresh')), []);
  } finally {
    await stopFixture();
    if (oldCache === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = oldCache;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
