import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserWSEndpoint, launchedEndpointMatches } from '../../scripts/browser-control.mjs';
import { startSession, stopSession, connectSession } from '../../scripts/session.mjs';
import { supervisorRequest, supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';
import { hasLaunchArguments, inspectProcess, launchMarker } from '../../scripts/supervisor-process.mjs';
import { guardBrowserProcesses } from '../helpers/browser-reaper.mjs';

for (const headless of [true, false]) {
  const headedAvailable = process.platform === 'linux'
    ? Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
    : process.env.BROWSER_TOOLS_TEST_HEADED === '1';
  test(`supervised sandboxed ${headless ? 'headless' : 'headed'} browser: navigation, eval, screenshot and cleanup`, {
    timeout: 120000, skip: !headless && !headedAvailable,
  }, (t) => smoke(t, headless));
}

async function smoke(t, headless) {
  const root = mkdtempSync(join(tmpdir(), 'bt-platform-smoke-'));
  guardBrowserProcesses(t, root, { stateRoots: ['cache'] });
  const oldCache = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = join(root, 'cache');
  const socket = supervisorSocketPath();
  const server = createServer((request, response) => response.end('<title>Platform smoke</title><h1>Linux and macOS</h1><script>window.answer=42</script>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let started;
  let browser;
  try {
    console.error('smoke: starting native browser');
    started = await startSession({ headless });
    const { id, browserId, pid, port, userDataDir, endpoint } = started;
    const record = { id: browserId, marker: launchMarker(browserId), port, userDataDir };
    const identity = inspectProcess(pid);
    assert(identity?.startIdentity);
    assert(hasLaunchArguments(record, identity));
    assert.doesNotMatch(identity.command, /(?:^|\s)--no-sandbox(?:\s|$)/);
    assert.equal(/(?:^|\s)--headless(?:=|\s|$)/.test(identity.command), headless);
    assert.equal(statSync(userDataDir).mode & 0o777, 0o700);
    assert.equal(await launchedEndpointMatches({ port, endpoint, verifyListener: (listener) => listener === pid }), true);
    assert.equal(await launchedEndpointMatches({ port, endpoint, verifyListener: () => false }), false);
    await assert.rejects(connectSession(id, { browserId: 'unknown-browser' }), /does not belong/);
    await assert.rejects(stopSession(id, { browserId: 'unknown-browser' }), /does not belong/);
    assert.equal(inspectProcess(pid)?.startIdentity, identity.startIdentity);
    browser = await connectSession(id, { browserId });
    const page = await browser.newPage({ background: true });
    assert.equal((await page.goto('http://127.0.0.1:' + server.address().port)).status(), 200);
    assert.equal(await page.title(), 'Platform smoke');
    assert.equal(await page.evaluate(() => window.answer), 42);
    const ua = await page.evaluate(() => navigator.userAgent);
    assert.equal(ua.includes('HeadlessChrome'), false);
    if (process.platform === 'linux') assert.match(ua, /Linux/);
    if (headless) {
      // A headless background tab may report a 0x0 window, so measure its own window.
      const windowed = await browser.newPage({ type: 'window', background: true });
      const fingerprint = await windowed.evaluate(() => ({ webdriver: navigator.webdriver, screen: [screen.width, screen.height], outer: [outerWidth, outerHeight] }));
      await windowed.close();
      assert.equal(fingerprint.webdriver, false);
      assert.ok(fingerprint.screen[0] > 800 && fingerprint.screen[1] > 600, `screen ${fingerprint.screen}`);
      assert.ok(fingerprint.outer[0] > 800 && fingerprint.outer[0] <= fingerprint.screen[0] && fingerprint.outer[1] <= fingerprint.screen[1], `window ${fingerprint.outer} on ${fingerprint.screen}`);
    }
    const screenshot = join(root, 'smoke.png');
    await page.screenshot({ path: screenshot });
    assert.ok(statSync(screenshot).size > 100);
    console.error('smoke: navigation/eval/screenshot passed');
    // Pages can detect Runtime.enable, so the backend must not send it. Console and page-error events
    // only arrive after that call, so their absence shows the protection is still on.
    const observed = await browser.newPage({ background: true });
    const events = [];
    observed.on('console', message => events.push(`console:${message.text()}`));
    observed.on('pageerror', error => events.push(`pageerror:${error.message}`));
    await observed.goto('http://127.0.0.1:' + server.address().port);
    await observed.evaluate(() => { console.log('smoke-log'); setTimeout(() => { throw new Error('smoke-error'); }, 0); });
    await new Promise(resolve => setTimeout(resolve, 500));
    await observed.close();
    assert.deepEqual(events, []);
    console.error('smoke: Runtime.enable stays off');
    await browser.disconnect(); browser = null;
    assert.deepEqual(await stopSession(id, { clean: true }), { stopped: true });
    started = null;
    assert.notEqual(inspectProcess(pid)?.startIdentity, identity.startIdentity);
    assert.equal(await browserWSEndpoint(port, 250), null);
    assert.equal(existsSync(userDataDir), false);
  } finally {
    try {
      await browser?.disconnect();
      if (started) await stopSession(started.id, { clean: true });
      await supervisorRequest(socket, 'daemon.stop').catch((error) => { if (error.code !== 'ENOENT') throw error; });
    } finally {
      await new Promise(resolve => server.close(resolve));
      if (oldCache === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
      else process.env.BROWSER_TOOLS_CACHE_DIR = oldCache;
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
