import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hasLaunchArguments, inspectProcess, launchMarker } from '../../scripts/supervisor-process.mjs';
import { supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';

const BIN = fileURLToPath(new URL('../../bin/browser-tools.mjs', import.meta.url));

function runBrowserTools(args, env, { allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf-8'),
        stderr: Buffer.concat(stderr).toString('utf-8'),
      };
      if (code === 0 || allowFailure) resolve(result);
      else reject(new Error(
        `browser-tools ${args.join(' ')} failed with ${signal || `exit ${code}`}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      ));
    });
  });
}

test('supervised headless macOS launch invokes the Dock-recents opt-out helper (launcher fixture)', { timeout: 30000, skip: process.platform !== 'darwin' }, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'browser-tools-headless-dock-e2e-'));
  const appDir = join(workspace, 'Fake Chrome.app');
  const chromeBin = join(appDir, 'Contents', 'MacOS', 'Fake Chrome');
  const binDir = join(workspace, 'bin');
  const osascriptBin = join(binDir, 'osascript');
  const launcherArgsFile = join(workspace, 'launcher-args');
  const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(binDir);

  writeFileSync(chromeBin, `#!/usr/bin/env node
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) {
  console.log('Google Chrome 151.0.0.0');
  process.exit(0);
}
const portArg = process.argv.find((arg) => arg.startsWith('--remote-debugging-port='));
const port = Number.parseInt(portArg?.split('=')[1] || '', 10);
const profile = process.argv.find(arg => arg.startsWith('--user-data-dir=')).slice(16);
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'DevToolsActivePort'), String(port) + '\\n/devtools/browser/test\\n');
const server = createServer((request, response) => {
  if (request.url === '/json/version') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ webSocketDebuggerUrl: \`ws://127.0.0.1:\${port}/devtools/browser/test\` }));
    return;
  }
  response.writeHead(404);
  response.end();
});
server.listen(port, '127.0.0.1');
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`, { mode: 0o755 });

  writeFileSync(osascriptBin, `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(launcherArgsFile)}
shift 4
${shellQuote(chromeBin)} "$@" >/dev/null 2>&1 &
printf '%s\\n' "$!"
`, { mode: 0o755 });

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    BROWSER_TOOLS_LEGACY: '',
    BROWSER_TOOLS_SESSION: '',
    BROWSER_TOOLS_BROWSER: '',
    BROWSER_TOOLS_CACHE_DIR: join(workspace, 'cache'),
    BROWSER_TOOLS_CONFIG_DIR: join(workspace, 'config'),
    BROWSER_TOOLS_CHROME_BIN: chromeBin,
  };
  try {
    const result = await runBrowserTools(['start', '--headless'], env);
    const started = JSON.parse(result.stdout);
    assert.ok(started.id);
    assert.ok(started.port > 0);
    assert.ok(started.pid > 1);
    assert.ok(existsSync(launcherArgsFile), 'headless macOS app launch must use the native workspace launcher');
    const launcherArgs = readFileSync(launcherArgsFile, 'utf-8').trim().split('\n');
    assert.deepEqual(launcherArgs.slice(0, 2), ['-l', 'JavaScript']);
    assert.equal(basename(launcherArgs[2]), 'mac-headless-launch.jxa');
    assert.equal(launcherArgs[3], appDir);
    assert.match(
      readFileSync(launcherArgs[2], 'utf-8'),
      /NSWorkspaceLaunchWithoutAddingToRecents/,
      'the native launcher must explicitly opt out of Dock recents',
    );
  } finally {
    try {
      const stopped = await runBrowserTools(['daemon', 'stop'], env, { allowFailure: true });
      if (stopped.code !== 0) assert.match(stopped.stderr, /ENOENT/);
    } finally { rmSync(workspace, { recursive: true, force: true }); }
  }
});

const nativeChrome = process.env.BROWSER_TOOLS_NATIVE_MAC_CHROME;
test('native macOS NSWorkspace Chrome survives daemon restart and stops with its verified identity', {
  skip: process.platform !== 'darwin' || !nativeChrome,
  timeout: 120_000,
}, async (t) => {
  const chromeBin = realpathSync(nativeChrome);
  assert(isAbsolute(nativeChrome) && /\.app\/Contents\/MacOS\/[^/]+$/.test(chromeBin), 'Specify the executable inside a real Chrome app bundle');
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'bt-native-mac-')));
  const env = {
    ...process.env,
    PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH ?? ''}`,
    BROWSER_TOOLS_CACHE_DIR: join(workspace, 'state'),
    BROWSER_TOOLS_CONFIG_DIR: join(workspace, 'config'),
    BROWSER_TOOLS_CHROME_SOURCE_DIR: join(workspace, 'unused-source'),
    BROWSER_TOOLS_CHROME_BIN: chromeBin,
    BROWSER_TOOLS_SESSION: '',
    BROWSER_TOOLS_BROWSER: '',
  };
  const socket = supervisorSocketPath({ env });
  const run = async (...args) => (await runBrowserTools(args, env)).stdout;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<title>Native workspace fixture</title>');
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  let clean = false;
  try {
    const initial = JSON.parse(await run('daemon', 'start'));
    const started = JSON.parse(await run('start', '--headless', '--anchor-pid', String(process.pid)));
    const original = inspectProcess(started.pid);
    assert(original?.startIdentity);
    assert.notEqual(original.parentPid, initial.pid, 'NSWorkspace launch is not a child of the daemon');
    assert(hasLaunchArguments({ id: started.browserId, marker: launchMarker(started.browserId),
      port: started.port, userDataDir: started.userDataDir }, original));
    await run('nav', `http://127.0.0.1:${server.address().port}/`, '--session', started.id);
    const daemon = inspectProcess(initial.pid);
    assert(daemon?.startIdentity);
    process.kill(initial.pid, 'SIGKILL');
    const deadline = performance.now() + 5000;
    while (inspectProcess(initial.pid)?.startIdentity === daemon.startIdentity && performance.now() < deadline) await delay(50);
    assert.notEqual(inspectProcess(initial.pid)?.startIdentity, daemon.startIdentity);
    const recovered = JSON.parse(await run('daemon', 'status'));
    assert.notEqual(recovered.pid, initial.pid);
    assert.deepEqual(recovered.sessions.map(({ id, browser }) => [id, browser.pid]), [[started.id, started.pid]]);
    assert.equal(inspectProcess(started.pid)?.startIdentity, original.startIdentity);
    assert.match(await run('eval', 'document.title', '--session', started.id), /Native workspace fixture/);
    assert.deepEqual(JSON.parse(await run('daemon', 'stop')), { stopped: true });
    assert.notEqual(inspectProcess(started.pid)?.startIdentity, original.startIdentity);
    assert(!existsSync(started.userDataDir));
    clean = true;
  } finally {
    if (!clean && existsSync(socket)) {
      const stopped = await runBrowserTools(['daemon', 'stop'], env, { allowFailure: true });
      if (stopped.code !== 0) t.diagnostic(`Unverified fixture shutdown; retained state at ${workspace}`);
      else clean = true;
    }
    if (clean) rmSync(workspace, { recursive: true, force: true });
    else t.diagnostic(`Fixture state retained at ${workspace}`);
  }
});
