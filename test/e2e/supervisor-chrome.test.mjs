import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectSession, loadSessionExtension, startSession, stopSession } from '../../scripts/session.mjs';
import { supervisorLockPath, supervisorRequest, supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';
import { inspectProcess, launchMarker } from '../../scripts/supervisor-process.mjs';
import { openLaunchJournal } from '../../scripts/supervisor-journal.mjs';
import { chromeScratchPath } from '../../scripts/supervisor-chrome.mjs';
import { SUPERVISOR_TICK_MS } from '../../scripts/supervisor.mjs';
import { leaseTab } from '../../scripts/tab-broker.mjs';
import { browserToolsChromeBin, connectLeasedTab, connectBrowser, withBrowser } from '../../scripts/browser-control.mjs';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { guardBrowserProcesses } from '../helpers/browser-reaper.mjs';

const bin = fileURLToPath(new URL('../../bin/browser-tools.mjs', import.meta.url));

// A browser-level CDP request observes attachment state without attaching to a page.
async function pageTargets(endpoint) {
  const socket = new WebSocket(endpoint, { handshakeTimeout: 2000 });
  try {
    await once(socket, 'open');
    const reply = once(socket, 'message', { signal: AbortSignal.timeout(2000) });
    socket.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
    const [frame] = await reply;
    const { id, result } = JSON.parse(frame);
    assert.equal(id, 1);
    return result.targetInfos.filter(({ type }) => type === 'page');
  } finally { socket.terminate(); }
}

async function assertNoPageAttachments(endpoint, expectedUrl) {
  const deadline = Date.now() + 2000;
  let targets;
  do {
    targets = await pageTargets(endpoint);
    assert(targets.some(({ url }) => url === expectedUrl), 'the expected page must still exist');
    if (!targets.some(({ attached }) => attached !== false)) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.deepEqual(targets.filter(({ attached }) => attached !== false), [], 'idle Chrome still has attached page targets');
}

test('supervisor recovery, recording, extensions, profiles and shared browser capacity', { timeout: 240_000 }, async (t) => {
  // One scenario restarts the daemon several times and exercises multiple real
  // browsers and recorders. Keep its operation deadlines independent of CI speed.
  const startedAt = performance.now();
  const phase = label => console.log(`supervisor e2e +${Math.round(performance.now() - startedAt)}ms: ${label}`);
  const root = mkdtempSync(join(process.env.BROWSER_TOOLS_TEST_SCRATCH || tmpdir(), 'bt-supervisor-e2e-'));
  guardBrowserProcesses(t, root, { stateRoots: ['.', 'other-state-root'] });
  const oldCache = process.env.BROWSER_TOOLS_CACHE_DIR;
  process.env.BROWSER_TOOLS_CACHE_DIR = root;
  const source = join(root, 'source');
  mkdirSync(join(source, 'Default', 'Local Storage'), { recursive: true });
  writeFileSync(join(source, 'Local State'), '{}');
  writeFileSync(join(source, 'Default', 'Preferences'), JSON.stringify({ profile: { name: 'Source Fixture' } }));
  const env = { ...process.env, BROWSER_TOOLS_LEGACY: '', BROWSER_TOOLS_SESSION: '', BROWSER_TOOLS_MAX_BROWSERS: '4',
    AGENT_CONFIG_DIR: join(root, 'agent'), BROWSER_TOOLS_CHROME_SOURCE_DIR: source };
  const launchEnv = join(root, 'launch.env');
  const invalidVersion = join(root, 'invalid-version');
  const stalledVersion = join(root, 'stalled-version');
  const probeEntered = join(root, 'probe-entered');
  if (process.platform === 'linux') {
    // Capture arguments to the distro launcher: Snap may sanitize the child's environment.
    const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const actualBin = browserToolsChromeBin();
    const wrapper = join(root, 'chrome-fixture');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = --version ]; then\n  if [ -f ${quote(invalidVersion)} ]; then echo 'unrecognized version'; exit 0; fi\n  if [ -f ${quote(stalledVersion)} ]; then trap '' TERM; echo "$$" > ${quote(probeEntered)}; exec /bin/sleep 15; fi\nelse\n  printf '%s\\n' "$TZ" "$LANG" > ${quote(launchEnv)}\nfi\nexec ${quote(actualBin)} "$@"\n`, { mode: 0o700 });
    env.BROWSER_TOOLS_CHROME_BIN = wrapper;
  }
  const path = supervisorSocketPath({ env });
  const server = createServer((_request, response) => response.end('<title>Supervisor recovery</title>'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const directory = join(root, 'extension');
  mkdirSync(directory);
  function writeExtension(version) {
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Local supervisor fixture', version,
      permissions: ['storage'], background: { service_worker: 'worker.js' },
    }));
    writeFileSync(join(directory, 'worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
  }
  writeExtension('1.0.0');
  let daemon;
  let browser;

  async function runDaemon() {
    const child = spawn(process.execPath, ['--experimental-sqlite', bin, 'daemon', 'run'], {
      env: { ...env, TZ: 'UTC', LANG: 'C' }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exited = once(child, 'exit');
    daemon = { child, exited };
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) assert.fail(`Daemon exited: ${stderr}`);
      try { return await supervisorRequest(path, 'daemon.status'); }
      catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
      await delay(25);
    }
    assert.fail(`Daemon not ready: ${stderr}`);
  }

  try {
    phase('start daemon and verify launch configuration');
    const first = await runDaemon();
    assert.equal(first.patchConfig.REBROWSER_PATCHES_RUNTIME_FIX_MODE, 'addBinding');
    assert.equal(first.limits.browser, 4);
    const cli = (args, patch) => promisify(execFile)(process.execPath, [bin, ...args], { env: { ...env, ...patch }, timeout: 45_000 });
    if (process.platform === 'linux') {
      writeFileSync(invalidVersion, '');
      await assert.rejects(cli(['start', '--headless']), { stderr: /Cannot determine Chrome version/ });
      assert.equal(existsSync(launchEnv), false, 'no Chrome launch after an invalid version response');
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).sessions, []);
      assert.deepEqual(readdirSync(join(root, 'supervisor', 'fresh')), []);
      rmSync(invalidVersion);
      writeFileSync(stalledVersion, '');
      const cancelled = assert.rejects(cli(['start', '--headless']), { stderr: /Browser launch cancelled by stop --all/ });
      void cancelled.catch(() => {});
      const deadline = Date.now() + 3000;
      while (!existsSync(probeEntered) && Date.now() < deadline) await delay(25);
      assert(existsSync(probeEntered), 'start must enter the stalled version probe');
      const stoppedProbe = inspectProcess(Number(readFileSync(probeEntered, 'utf8')));
      assert(stoppedProbe?.startIdentity);
      const stopStarted = performance.now();
      assert.deepEqual(JSON.parse((await cli(['stop', '--all'])).stdout), { stopped: true });
      assert(performance.now() - stopStarted < 4000, 'stop --all should not wait for the probe timeout');
      assert.notEqual(inspectProcess(stoppedProbe.pid)?.startIdentity, stoppedProbe.startIdentity);
      await cancelled;
      assert.equal(existsSync(launchEnv), false, 'a cancelled start must not spawn Chrome');
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).sessions, []);

      rmSync(probeEntered);
      const shutdownCancelled = assert.rejects(cli(['start', '--headless']), { stderr: /Browser launch cancelled by daemon shutdown/ });
      void shutdownCancelled.catch(() => {});
      const probeDeadline = Date.now() + 3000;
      while (!existsSync(probeEntered) && Date.now() < probeDeadline) await delay(25);
      assert(existsSync(probeEntered), 'start must enter the stalled probe before daemon stop');
      const shutdownProbe = inspectProcess(Number(readFileSync(probeEntered, 'utf8')));
      assert(shutdownProbe?.startIdentity);
      const shutdownStarted = performance.now();
      assert.deepEqual(JSON.parse((await cli(['daemon', 'stop'])).stdout), { stopped: true });
      assert(performance.now() - shutdownStarted < 4000, 'daemon stop should not wait for the probe timeout');
      assert.notEqual(inspectProcess(shutdownProbe.pid)?.startIdentity, shutdownProbe.startIdentity);
      await shutdownCancelled;
      assert.deepEqual(await daemon.exited, [0, null]);
      assert.equal(existsSync(launchEnv), false, 'daemon shutdown must not let the pending launch spawn Chrome');
      const journal = await openLaunchJournal(realpathSync(root));
      try { assert.deepEqual(journal.list(), []); }
      finally { journal.close(); }
      rmSync(stalledVersion);
      await runDaemon();
    }
    phase('launch Chrome and verify page and session activity');
    const started = JSON.parse((await cli(['start', '--headless', '--idle', '120'], { TZ: 'Pacific/Auckland', LANG: 'en_NZ.UTF-8' })).stdout);
    if (process.platform === 'linux') {
      assert.deepEqual(readFileSync(launchEnv, 'utf8').trimEnd().split('\n'), ['Pacific/Auckland', 'en_NZ.UTF-8']);
    }
    started.endpoint = await supervisorRequest(path, 'browser.endpoint', { id: started.id });
    const idleFor = async () => (await supervisorRequest(path, 'daemon.status')).sessions.find(({ id }) => id === started.id).idleForMs;
    await delay(100);
    const beforeStatus = await idleFor();
    await cli(['status']);
    assert(await idleFor() >= beforeStatus, 'unscoped inventory does not keep a session alive');
    await assert.rejects(cli(['status', '--session', started.id, '--browser', 'unknown-browser']), { stderr: /does not belong/ });
    assert(await idleFor() >= beforeStatus, 'a mistargeted status does not refresh the session');
    const selectedStatus = JSON.parse((await cli(['status', '--session', started.id])).stdout);
    assert.equal(selectedStatus.id, started.id);
    assert(selectedStatus.idleForMs < beforeStatus, 'targeted status refreshes the session idle clock');
    await assert.rejects(loadSessionExtension(started.id, directory), /requires a session started/);
    browser = await connectSession(started.id);
    const page = await browser.newPage();
    assert.equal((await page.goto(url)).status(), 200);
    assert.equal(await page.title(), 'Supervisor recovery');
    if (process.platform === 'linux') {
      const timeZone = (tab) => tab.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      assert.equal(await timeZone(page), 'Pacific/Auckland');
      const other = JSON.parse((await cli(['start', '--headless'], { TZ: 'America/Phoenix', LANG: 'en_US.UTF-8' })).stdout);
      try {
        assert.notEqual(other.browserId, started.browserId);
        assert.deepEqual(readFileSync(launchEnv, 'utf8').trimEnd().split('\n'), ['America/Phoenix', 'en_US.UTF-8']);
        const connection = await connectSession(other.id, { browserId: other.browserId });
        try {
          const tab = await connection.newPage();
          await tab.goto(url);
          assert.equal(await timeZone(tab), 'America/Phoenix');
          assert.equal(await timeZone(page), 'Pacific/Auckland', 'a new launch cannot change an existing browser time zone');
        } finally { await connection.disconnect(); }
      } finally { await stopSession(other.id, { browserId: other.browserId }); }
    }
    assert((await pageTargets(started.endpoint)).some((target) => target.url === url && target.attached === true),
      'positive control: an SDK connection attaches to the fixture page');
    await browser.disconnect();
    browser = null;
    await assertNoPageAttachments(started.endpoint, url);

    phase('verify isolated daemon and recover the original browser');
    const isolatedEnv = { ...env, BROWSER_TOOLS_CACHE_DIR: join(root, 'other-state-root') };
    const isolatedPath = supervisorSocketPath({ env: isolatedEnv });
    const isolatedCli = (args) => promisify(execFile)(process.execPath, [bin, ...args], { env: isolatedEnv, timeout: 10_000 });
    try {
      const isolated = JSON.parse((await isolatedCli(['daemon', 'start'])).stdout);
      assert.notEqual(isolated.pid, first.pid);
      assert.deepEqual(isolated.sessions, []);
      await isolatedCli(['stop', '--all']);
      assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: started.id }), started.endpoint);
    } finally {
      await supervisorRequest(isolatedPath, 'daemon.stop').catch((error) => { if (error.code !== 'ENOENT') throw error; });
      for (const role of ['owner', 'startup']) rmSync(supervisorLockPath(isolatedPath, role), { force: true });
    }
    daemon.child.kill('SIGKILL');
    assert.deepEqual(await daemon.exited, [null, 'SIGKILL']);
    const replacement = await runDaemon();
    assert.notEqual(replacement.pid, first.pid);
    assert.deepEqual(replacement.sessions.map(({ id }) => id), [started.id]);
    assert.equal(replacement.sessions[0].anchor.pid, process.pid);
    assert.equal(replacement.sessions[0].idleMs, 120_000);
    assert.deepEqual(replacement.sessions[0].browser, { pid: started.pid, port: started.port, headless: true, pooled: false });
    assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: started.id }), started.endpoint);
    browser = await connectSession(started.id);
    const pages = await browser.pages();
    const recovered = pages.find((page) => page.url() === url);
    assert.equal(await recovered.title(), 'Supervisor recovery');
    for (const other of pages) if (other !== recovered) await other.close();
    browser.disconnect();
    browser = null;
    assert.match((await cli(['eval', 'document.title'])).stdout, /Supervisor recovery/);
    const externalAddress = (await cli(['endpoint'])).stdout.trim();
    assert.notEqual(externalAddress, started.endpoint);
    const external = new WebSocket(externalAddress, { handshakeTimeout: 5000 });
    await once(external, 'open');
    const versionReply = once(external, 'message');
    external.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
    const [versionFrame] = await versionReply;
    assert.match(JSON.parse(versionFrame).result.product, /Chrom(?:e|ium)\//);
    const nestedCli = (extra) => promisify(execFile)(process.execPath, ['-e', `
      const { spawnSync } = require('node:child_process');
      const run = spawnSync(process.execPath, ${JSON.stringify([bin, 'eval', 'document.title', ...extra])}, { stdio: 'inherit' });
      process.exitCode = run.status ?? 1;
    `], { env, timeout: 5000 });
    await assert.rejects(nestedCli([]), { stderr: /No browser for this process anchor/ });
    assert.match((await nestedCli(['--session', started.id])).stdout, /Supervisor recovery/);
    const run = (args) => promisify(execFile)(process.execPath, [bin, ...args], {
      env: { ...env, BROWSER_TOOLS_SESSION: started.id }, timeout: 45_000,
    });
    assert.equal(JSON.parse((await run(['status', '--json'])).stdout).id, started.id);
    const explicit = await promisify(execFile)(process.execPath, [bin, 'eval', 'document.title', '--session', started.id], { env, timeout: 5000 });
    assert.match(explicit.stdout, /Supervisor recovery/);
    const cdp = await run(['cdp', 'call', 'Runtime.evaluate', '--params', '{"expression":"document.title","returnByValue":true}']);
    assert.equal(JSON.parse(cdp.stdout).result.value, 'Supervisor recovery');
    assert.match((await run(['extract-article'])).stdout, /TITLE: Supervisor recovery/);
    const screenshot = (await run(['screenshot'])).stdout.trim();
    assert.equal(join(realpathSync(root), 'artifacts'), join(screenshot, '..'));
    assert.equal(statSync(screenshot).mode & 0o777, 0o600);
    const explicitScreenshot = join(root, 'keep.png');
    await run(['screenshot', '--output', explicitScreenshot]);
    await assertNoPageAttachments(started.endpoint, url);
    const interrupted = join(root, 'interrupted_events.jsonl');
    phase('exercise recorder failures, concurrent captures and daemon loss');
    const interruptedRun = JSON.parse((await run(['record-cdp', 'start', '--output', interrupted, '--domain', 'Network'])).stdout);
    const interruptedUrl = `${url}?interrupted=1`;
    await run(['nav', interruptedUrl]);
    assert(inspectProcess(interruptedRun.workerPid)?.startIdentity);
    process.kill(interruptedRun.workerPid, 'SIGKILL');
    const failureDeadline = Date.now() + 5000;
    let failed;
    do {
      failed = JSON.parse((await run(['record-cdp', 'status'])).stdout);
      if (failed.status === 'failed' && !failed.recording) break;
      await delay(50);
    } while (Date.now() < failureDeadline);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.recording, false);
    assert.equal(existsSync(interrupted), false, 'a partial capture must not look complete');
    assert.equal(statSync(failed.partialDirectory).mode & 0o777, 0o700);
    assert.match(readFileSync(join(failed.partialDirectory, basename(interrupted)), 'utf8'), /interrupted=1/);
    await assert.rejects(run(['record-cdp', 'stop']), { stderr: /partial capture retained/ });
    rmSync(failed.partialDirectory, { recursive: true });
    const captures = { har: join(root, 'fixture_network.har'), cdp: join(root, 'fixture_events.jsonl'), gif: join(root, 'fixture_walkthrough.gif') };
    await run(['record-har', 'start', '--output', captures.har]);
    await run(['record-cdp', 'start', '--output', captures.cdp, '--domain', 'Network']);
    await run(['record-gif', 'start', '--output', captures.gif, '--scale', '0.2', '--fps', '2', '--pre-roll-ms', '100', '--post-roll-ms', '100']);
    const status = (await supervisorRequest(path, 'daemon.status')).sessions[0];
    assert.equal(status.resources.filter(({ kind }) => kind === 'recorder').length, 3);
    const browserStatus = async () => JSON.parse((await cli(['status', '--session', started.id, '--browser', started.browserId])).stdout);
    const { recorders } = await browserStatus();
    assert.deepEqual(recorders, status.browsers.find(({ id }) => id === started.browserId).recorders);
    assert.deepEqual(recorders.map(({ kind }) => kind).sort(), ['cdp', 'gif', 'har']);
    for (const recorder of recorders) {
      assert.deepEqual(Object.keys(recorder).sort(), ['browserId', 'kind', 'phase', 'workerPid']);
      assert.equal(recorder.browserId, started.browserId);
      assert.equal(recorder.phase, 'recording');
      assert(inspectProcess(recorder.workerPid)?.startIdentity);
    }
    assert.equal(new Set(recorders.map(({ workerPid }) => workerPid)).size, 3);
    await run(['nav', `${url}?captured=1`]);
    await run(['record-cdp', 'stop']);
    assert.deepEqual((await browserStatus()).recorders.map(({ kind }) => kind).sort(), ['gif', 'har']);
    assert.match(readFileSync(captures.cdp, 'utf8'), /Network\.requestWillBeSent/);
    const externalClosed = once(external, 'close');
    assert.deepEqual(JSON.parse((await cli(['stop'])).stdout), { stopped: true });
    await externalClosed;
    await assert.rejects(once(new WebSocket(externalAddress), 'open'), /404/);
    assert(JSON.parse(readFileSync(captures.har, 'utf8')).log.entries.some(({ request }) => request.url === `${url}?captured=1`));
    assert.match(readFileSync(captures.gif).subarray(0, 6).toString(), /^GIF8[79]a$/);
    for (const file of Object.values(captures)) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(started.userDataDir), false);
    assert(existsSync(screenshot), 'default screenshot should outlive the session');
    const pastRetention = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    utimesSync(screenshot, pastRetention, pastRetention);
    utimesSync(explicitScreenshot, pastRetention, pastRetention);
    await supervisorRequest(path, 'browser.gc');
    assert.equal(existsSync(screenshot), false);
    assert(existsSync(explicitScreenshot), 'explicit screenshot output is not managed');
    assert.equal(inspectProcess(started.pid), null);
    assert.equal((await supervisorRequest(path, 'daemon.status')).sessions.length, 0);

    const surviving = await startSession({ headless: true });
    const crashCaptures = { har: join(root, 'crash_network.har'), cdp: join(root, 'crash_events.jsonl'), gif: join(root, 'crash_walkthrough.gif') };
    const fixtureUrl = `${url}?during-recovery=1`;
    const captureCli = (args) => cli([...args, '--session', surviving.id]);
    await captureCli(['nav', url]);
    const workers = [];
    for (const [kind, file] of Object.entries(crashCaptures)) {
      const args = ['--output', file];
      if (kind === 'cdp') args.push('--domain', 'Network');
      if (kind === 'gif') args.push('--scale', '0.2', '--fps', '2', '--pre-roll-ms', '100', '--post-roll-ms', '100');
      const report = JSON.parse((await captureCli([`record-${kind}`, 'start', ...args])).stdout);
      assert.equal(report.phase, 'recording');
      const identity = inspectProcess(report.workerPid);
      assert(identity?.startIdentity, `could not identify the ${kind} worker`);
      workers.push(identity);
      assert(!existsSync(file), 'recording output is staged until finalization');
    }
    await captureCli(['nav', fixtureUrl]);
    assert.equal(daemon.child.kill('SIGKILL'), true);
    assert.deepEqual(await daemon.exited, [null, 'SIGKILL']);
    const recoveredRecordingSession = await runDaemon();
    assert.deepEqual(recoveredRecordingSession.sessions.map(({ id, browser }) => [id, browser.pid]), [[surviving.id, surviving.pid]]);
    const workerDeadline = Date.now() + 8000;
    const workerAlive = ({ pid, startIdentity }) => inspectProcess(pid)?.startIdentity === startIdentity;
    while (workers.some(workerAlive) && Date.now() < workerDeadline) await delay(50);
    assert(!workers.some(workerAlive), 'recording worker survived daemon loss');
    assert(JSON.parse(readFileSync(crashCaptures.har, 'utf8')).log.entries.some(({ request }) => request.url === fixtureUrl));
    assert(readFileSync(crashCaptures.cdp, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      .some(({ method, params }) => method === 'Network.requestWillBeSent' && params.request.url === fixtureUrl));
    assert.match(readFileSync(crashCaptures.gif).subarray(0, 6).toString(), /^GIF8[79]a$/);
    for (const file of Object.values(crashCaptures)) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert(!readdirSync(root).some((name) => name.startsWith('.browser-tools-capture-')));
    await assertNoPageAttachments(surviving.endpoint, fixtureUrl);

    phase('verify anchor exit cleans its browser without touching another session');
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
    const exited = once(owner, 'exit');
    try {
      await once(owner, 'spawn');
      const { stdout: launchInfo } = await promisify(execFile)(process.execPath,
        [bin, 'start', '--headless', '--anchor-pid', String(owner.pid)], { env, timeout: 30_000 });
      const owned = JSON.parse(launchInfo);
      const strictTick = process.env.BROWSER_TOOLS_TEST_STRICT_ANCHOR_TICK === '1';
      const anchorCaptures = { cdp: join(root, 'anchor-death.jsonl'), har: join(root, 'anchor-death.har'), gif: join(root, 'anchor-death.gif') };
      const recordedUrl = `${url}?anchor-teardown=1`;
      if (strictTick) {
        const scoped = (args) => cli([...args, '--session', owned.id]);
        await scoped(['nav', url]);
        await scoped(['record-cdp', 'start', '--output', anchorCaptures.cdp, '--post-wait-ms', '1500']);
        await scoped(['record-har', 'start', '--output', anchorCaptures.har, '--idle-ms', '1500', '--drain-timeout-ms', '2500']);
        await scoped(['record-gif', 'start', '--output', anchorCaptures.gif, '--scale', '0.2', '--fps', '2', '--pre-roll-ms', '100', '--post-roll-ms', '1500']);
        await scoped(['nav', recordedUrl]);
        const { recorders } = JSON.parse((await scoped(['status', '--browser', owned.browserId])).stdout);
        assert.deepEqual(recorders.map(({ kind, phase }) => [kind, phase]).sort(),
          [['cdp', 'recording'], ['gif', 'recording'], ['har', 'recording']]);
      }
      owner.kill('SIGKILL');
      await exited;
      const anchorGoneAt = performance.now();
      const deadline = anchorGoneAt + 5000;
      while (inspectProcess(owned.pid) && performance.now() < deadline) await delay(10);
      const browserExitMs = performance.now() - anchorGoneAt;
      assert.equal(inspectProcess(owned.pid), null);
      while (existsSync(owned.userDataDir) && performance.now() < deadline) await delay(10);
      const profileRemovalMs = performance.now() - anchorGoneAt;
      assert.equal(existsSync(owned.userDataDir), false);
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).sessions.map(({ id }) => id), [surviving.id]);
      assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: surviving.id }), surviving.endpoint);
      if (strictTick) {
        const cdp = readFileSync(anchorCaptures.cdp, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert(cdp.some(({ method, params }) => method === 'Network.requestWillBeSent' && params.request.url === recordedUrl));
        const har = JSON.parse(readFileSync(anchorCaptures.har, 'utf8'));
        assert(har.log.entries.some(({ request }) => request.url === recordedUrl));
        assert.match(readFileSync(anchorCaptures.gif).subarray(0, 6).toString(), /^GIF8[79]a$/);
        for (const path of Object.values(anchorCaptures)) assert.equal(statSync(path).mode & 0o777, 0o600);
        t.diagnostic(`anchor death with three active recorders: browser exit ${Math.round(browserExitMs)}ms, profile removal ${Math.round(profileRemovalMs)}ms, tick ${SUPERVISOR_TICK_MS}ms`);
        assert(browserExitMs <= SUPERVISOR_TICK_MS && profileRemovalMs <= SUPERVISOR_TICK_MS,
          'design acceptance gate: anchor teardown must finish within one supervisor tick');
      }
    } finally { owner.kill(); await exited; }

    const offlineOwner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
    const offlineOwnerExited = once(offlineOwner, 'exit');
    try {
      await once(offlineOwner, 'spawn');
      const owned = JSON.parse((await cli(['start', '--headless', '--anchor-pid', String(offlineOwner.pid)])).stdout);
      daemon.child.kill('SIGKILL');
      await daemon.exited;
      offlineOwner.kill('SIGKILL');
      await offlineOwnerExited;
      assert(inspectProcess(owned.pid), 'anchor-owned Chrome survives while the daemon is offline');
      const recovered = await runDaemon();
      assert.deepEqual(recovered.sessions.map(({ id }) => id), [surviving.id]);
      assert.equal(inspectProcess(owned.pid), null);
      assert.equal(existsSync(owned.userDataDir), false);
      assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: surviving.id }), surviving.endpoint);
    } finally { offlineOwner.kill(); await offlineOwnerExited; }

    const crashed = await startSession({ headless: true });
    process.kill(crashed.pid, 'SIGKILL');
    const crashDeadline = Date.now() + 5000;
    let inventory;
    do {
      inventory = (await supervisorRequest(path, 'daemon.status')).sessions.map(({ id }) => id);
      if (!inventory.includes(crashed.id)) break;
      await delay(50);
    } while (Date.now() < crashDeadline);
    assert.deepEqual(inventory, [surviving.id]);
    assert.equal(existsSync(crashed.userDataDir), false);
    assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: surviving.id }), surviving.endpoint);
    await stopSession(surviving.id);

    phase('load and update a real MV3 extension');
    const withExtension = await startSession({ headless: true, extensions: [directory] });
    const [installed] = withExtension.extensions;
    assert.equal(installed.workerVerified, true);
    browser = await connectSession(withExtension.id);
    const workerFor = async () => (await browser.waitForTarget((target) =>
      target.type() === 'service_worker' && target.url().startsWith(`chrome-extension://${installed.id}/`))).worker();
    await (await workerFor()).evaluate(() => chrome.storage.local.set({ example: 'keep' }));
    await browser.disconnect();
    browser = null;
    writeExtension('1.0.1');
    const { stdout: update } = await promisify(execFile)(process.execPath, [bin, 'extensions', 'update', directory], {
      env: { ...env, BROWSER_TOOLS_SESSION: withExtension.id }, timeout: 40_000,
    });
    assert.deepEqual(JSON.parse(update), { ...installed, version: '1.0.1' });
    browser = await connectSession(withExtension.id);
    assert.equal(await (await workerFor()).evaluate(async () => (await chrome.storage.local.get('example')).example), 'keep');
    await browser.disconnect();
    browser = null;
    await stopSession(withExtension.id);

    phase('verify clone persistence, screenshot and crash recovery');
    const clone = await startSession({ headless: true, profileName: 'Default' });
    await assert.rejects(startSession({ headless: true, profileName: 'Default', forceProfileSync: true }), /already reserved/);
    browser = await connectSession(clone.id);
    const clonePage = await browser.newPage();
    await clonePage.goto(url);
    await clonePage.evaluate(() => { document.cookie = 'supervisor_fixture=stored; Max-Age=3600; Path=/'; });
    await browser.disconnect();
    browser = null;
    const artifact = (await cli(['screenshot', '--session', clone.id])).stdout.trim();
    const artifactBytes = readFileSync(artifact);
    assert(artifactBytes.length > 0);
    const artifactDir = join(realpathSync(root), 'artifacts');
    assert.equal(join(artifact, '..'), artifactDir);
    const expiredArtifact = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    utimesSync(artifact, expiredArtifact, expiredArtifact);
    assert.equal(daemon.child.kill('SIGKILL'), true);
    assert.deepEqual(await daemon.exited, [null, 'SIGKILL']);
    const recoveredClone = await runDaemon();
    assert.deepEqual(recoveredClone.sessions.map(({ id, browser }) => [id, browser.pid]), [[clone.id, clone.pid]]);
    assert.equal(await supervisorRequest(path, 'browser.endpoint', { id: clone.id }), clone.endpoint);
    assert(existsSync(clone.userDataDir));
    assert.deepEqual(readFileSync(artifact), artifactBytes);
    browser = await connectSession(clone.id);
    const recoveredPage = (await browser.pages()).find((page) => page.url() === url);
    assert(recoveredPage, 'the original clone page survived the daemon crash');
    assert.match(await recoveredPage.evaluate(() => document.cookie), /supervisor_fixture=stored/);
    await browser.disconnect();
    browser = null;
    const recentArtifact = join(artifactDir, `screenshot-${randomUUID()}.png`);
    writeFileSync(recentArtifact, artifactBytes, { mode: 0o600, flag: 'wx' });
    await stopSession(clone.id);
    assert(existsSync(clone.userDataDir));
    assert.deepEqual(readFileSync(artifact), artifactBytes, 'stop does not collect even an expired screenshot');
    const unrelated = join(artifactDir, 'unrelated.png');
    writeFileSync(unrelated, 'keep this file');
    utimesSync(unrelated, expiredArtifact, expiredArtifact);
    const alias = join(artifactDir, `screenshot-${randomUUID()}.png`);
    symlinkSync(unrelated, alias);
    assert.deepEqual(JSON.parse((await cli(['gc'])).stdout), { removedClones: [], removedArtifacts: [basename(artifact)] });
    assert(!existsSync(artifact));
    assert.deepEqual(readFileSync(recentArtifact), artifactBytes);
    assert.equal(readFileSync(alias, 'utf8'), 'keep this file');
    assert.equal(readFileSync(unrelated, 'utf8'), 'keep this file');

    // Seed the durable state left by a daemon interrupted between the two rename calls.
    assert.equal(daemon.child.kill('SIGKILL'), true);
    assert.deepEqual(await daemon.exited, [null, 'SIGKILL']);
    const swapId = randomUUID();
    const previous = `${clone.userDataDir}.previous-${swapId}`;
    const staged = `${clone.userDataDir}.stage-${swapId}`;
    const journal = await openLaunchJournal(realpathSync(root));
    try {
      journal.intent({ id: swapId, port: clone.port, cloneKey: basename(clone.userDataDir),
        marker: launchMarker(swapId), userDataDir: clone.userDataDir,
        tempDir: process.platform === 'linux' ? chromeScratchPath(swapId) : null });
    } finally { journal.close(); }
    mkdirSync(staged, { mode: 0o700 });
    writeFileSync(join(staged, '.browser-tools-clone'), '', { mode: 0o600 });
    renameSync(clone.userDataDir, previous);
    assert.deepEqual((await runDaemon()).sessions, []);
    assert(existsSync(clone.userDataDir));
    assert(!existsSync(previous));
    assert(!existsSync(staged));

    const reused = await startSession({ headless: true, profileName: 'Default' });
    assert.equal(reused.userDataDir, clone.userDataDir);
    const expired = new Date(Date.now() - 15 * 24 * 60 * 60_000);
    const stamp = join(reused.userDataDir, '.browser-tools-clone');
    const gc = () => supervisorRequest(path, 'browser.gc');
    utimesSync(stamp, expired, expired);
    assert.deepEqual(await gc(), { removedClones: [], removedArtifacts: [] });
    browser = await connectSession(reused.id);
    const reusedPage = await browser.newPage();
    await reusedPage.goto(url);
    assert.match(await reusedPage.evaluate(() => document.cookie), /supervisor_fixture=stored/);
    await browser.disconnect();
    browser = null;
    await stopSession(reused.id);
    assert.deepEqual(await gc(), { removedClones: [], removedArtifacts: [] });
    utimesSync(stamp, expired, expired);
    // A surviving helper may outlive its journal entry. Its profile argument
    // must protect the clone, but does not authorize sending it any signal.
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--',
      '--type=utility', `--user-data-dir=${reused.userDataDir}`], { stdio: 'ignore' });
    const helperExited = once(helper, 'exit');
    try {
      await once(helper, 'spawn');
      const identity = inspectProcess(helper.pid).startIdentity;
      assert.deepEqual(await gc(), { removedClones: [], removedArtifacts: [] });
      await assert.rejects(startSession({ headless: true, profileName: 'Default', forceProfileSync: true }), /still in use by a live process/);
      assert.equal(inspectProcess(helper.pid)?.startIdentity, identity);
      assert.equal(statSync(stamp).mtimeMs, expired.getTime());
    } finally { helper.kill('SIGTERM'); await helperExited; }
    assert.equal((await gc()).removedClones.length, 1);
    assert.equal(existsSync(clone.userDataDir), false);
    const freshCopy = await startSession({ headless: true, profileName: 'Default' });
    await stopSession(freshCopy.id, { clean: true });
    assert.equal(existsSync(freshCopy.userDataDir), false);
    assert(existsSync(join(source, 'Default', 'Preferences')));

    phase('exercise pooled page isolation, queueing and dedicated capacity');
    const served = spawn(process.execPath, [bin, 'serve', '--headless', '--max-tabs', '2', '--until-stdin-closes'],
      { env, stdio: ['pipe', 'pipe', 'inherit'] });
    const servedExit = once(served, 'exit');
    const lines = createInterface({ input: served.stdout });
    const dedicated = [];
    let lease, otherLease;
    try {
      const broker = await Promise.race([
        once(lines, 'line').then(([line]) => JSON.parse(line)),
        servedExit.then(([code]) => assert.fail(`Broker exited before startup: ${code}`)),
      ]);
      lease = await leaseTab(broker.url);
      otherLease = await leaseTab(broker.url);
      await assertNoPageAttachments(lease.cdpUrl, lease.tabUrl);
      const beforeLeaseClient = await pageTargets(lease.cdpUrl);
      assert(beforeLeaseClient.some(({ targetId }) => targetId === otherLease.targetId),
        'positive control: the other lease has a real page in the same browser');
      const pooled = await connectLeasedTab({ cdpUrl: lease.cdpUrl, tabUrl: lease.tabUrl });
      try {
        assert.deepEqual((await pooled.browser.pages()).map((page) => page.url()), [lease.tabUrl]);
        const attached = (await pageTargets(lease.cdpUrl)).filter(({ attached }) => attached);
        assert.deepEqual(attached.map(({ targetId }) => targetId), [lease.targetId]);
        await pooled.page.goto(url);
        assert.equal(await pooled.page.title(), 'Supervisor recovery');
      } finally { await pooled.browser.disconnect(); }
      await assertNoPageAttachments(lease.cdpUrl, url);
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).pool, { tabs: 2, waiting: 0, running: true });
      const waiting = leaseTab(broker.url);
      void waiting.catch(() => {});
      for (let i = 0; i < 3; i++) dedicated.push(await startSession({ headless: true }));
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).pool, { tabs: 2, waiting: 1, running: true });
      await assert.rejects(startSession({ headless: true }), /browser capacity reached/);
      const previousTab = lease.targetId;
      lease.release();
      lease = await waiting;
      assert.notEqual(lease.targetId, previousTab);
      served.stdin.end();
      assert.deepEqual(await servedExit, [0, null]);
      assert.equal(await lease.ended, 'closed');
      assert.equal(await otherLease.ended, 'closed');
      assert.equal((await supervisorRequest(path, 'daemon.status')).pool, null);
      dedicated.push(await startSession({ headless: true }));
    } finally {
      lease?.release();
      otherLease?.release();
      lines.close();
      served.stdin.end();
      await servedExit;
      phase('stop all dedicated browsers and verify profile cleanup');
      await promisify(execFile)(process.execPath, [bin, 'stop', '--all'], { env, timeout: 45_000 });
      assert.deepEqual((await supervisorRequest(path, 'daemon.status')).sessions, []);
      for (const { pid, userDataDir } of dedicated) {
        assert.equal(inspectProcess(pid), null);
        assert(!existsSync(userDataDir));
      }
    }

    const autoRecovered = JSON.parse((await cli(['start', '--headless'])).stdout);
    await cli(['nav', `${url}?browser=first`]);
    const sibling = JSON.parse((await cli(['start', '--headless'])).stdout);
    assert.equal(sibling.id, autoRecovered.id);
    assert.notEqual(sibling.browserId, autoRecovered.browserId);
    await cli(['nav', `${url}?browser=second`]);
    assert.match((await cli(['eval', 'location.search'])).stdout, /browser=second/);
    assert.match((await cli(['eval', 'location.search', '--browser', autoRecovered.browserId])).stdout, /browser=first/);
    await assert.rejects(connectBrowser(autoRecovered.port), /requires a supervised session ID/);
    await assert.rejects(connectBrowser(autoRecovered.id, { ownerToken: 'obsolete' }), /requires a supervised session ID/);
    let scoped;
    await assert.rejects(withBrowser(autoRecovered.id, async (attached) => {
      scoped = attached;
      assert((await attached.pages()).some((page) => page.url() === `${url}?browser=first`));
      throw new Error('SDK callback fixture');
    }, { browserId: autoRecovered.browserId }), /SDK callback fixture/);
    assert.equal(scoped.connected, false);
    await assertNoPageAttachments(await supervisorRequest(path, 'browser.endpoint', { id: autoRecovered.browserId }), `${url}?browser=first`);
    const otherGroup = await startSession({ headless: true });
    const crossGroup = ['--session', autoRecovered.id, '--browser', otherGroup.browserId];
    await assert.rejects(cli(['stop', ...crossGroup]), { stderr: /Browser does not belong/ });
    await assert.rejects(connectSession(autoRecovered.id, { browserId: otherGroup.browserId }), /Browser does not belong/);
    assert(inspectProcess(otherGroup.pid)?.startIdentity);
    await stopSession(otherGroup.id);
    const stalePid = daemon.child.pid;
    assert.equal(daemon.child.kill('SIGKILL'), true);
    assert.deepEqual(await daemon.exited, [null, 'SIGKILL']);
    await assert.rejects(supervisorRequest(path, 'daemon.status'), { code: 'ECONNREFUSED' });
    phase('verify automatic daemon recovery and final shutdown');
    const automatic = JSON.parse((await cli(['daemon', 'status'])).stdout);
    assert.notEqual(automatic.pid, stalePid);
    assert.match((await cli(['eval', 'document.title'])).stdout, /Supervisor recovery/);
    assert.deepEqual(automatic.sessions.map(({ id, browsers }) => [id, browsers.map(({ pid }) => pid)]),
      [[autoRecovered.id, [autoRecovered.pid, sibling.pid]]]);
    await cli(['stop', '--browser', autoRecovered.browserId]);
    assert.equal(inspectProcess(autoRecovered.pid), null);
    assert.match((await cli(['eval', 'location.search', '--session', autoRecovered.id])).stdout, /browser=second/);
    process.kill(automatic.pid, 'SIGKILL');
    const interruptedStopDeadline = performance.now() + 3000;
    while (inspectProcess(automatic.pid) && performance.now() < interruptedStopDeadline) await delay(25);
    assert.equal(inspectProcess(automatic.pid), null);
    assert(inspectProcess(sibling.pid), 'the remaining browser survives the daemon crash');
    // Recovery needs to work even if the socket entry was lost separately.
    rmSync(path, { force: true });
    await assert.rejects(supervisorRequest(path, 'daemon.status'), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse((await cli(['daemon', 'stop'])).stdout), { stopped: true });
    assert.equal(inspectProcess(sibling.pid), null);
    assert(!existsSync(sibling.userDataDir));
  } finally {
    browser?.disconnect();
    if (daemon) {
      const stopDaemon = () => supervisorRequest(path, 'daemon.stop', {}, { timeoutMs: 6000 });
      await stopDaemon().catch(async (error) => {
        if (error.code === 'ECONNREFUSED') {
          await promisify(execFile)(process.execPath, [bin, 'stop', '--all'], { env, timeout: 45_000 });
          await stopDaemon();
        } else if (error.code !== 'ENOENT') daemon.child.kill('SIGTERM');
      });
      await daemon.exited;
    }
    await new Promise((resolve) => server.close(resolve));
    for (const role of ['owner', 'startup']) rmSync(supervisorLockPath(path, role), { force: true });
    rmSync(root, { force: true, recursive: true });
    if (oldCache === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = oldCache;
  }
});
