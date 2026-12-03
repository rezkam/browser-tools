import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromeLaunchArgs, launchedEndpointMatches } from '../scripts/browser-control.mjs';
import { createChromeManager } from '../scripts/supervisor-chrome.mjs';
import { openLaunchJournal } from '../scripts/supervisor-journal.mjs';
import { hasLaunchArguments, inspectProcess, launchMarker } from '../scripts/supervisor-process.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';

test('Linux headed launch without a caller display fails before recording a launch intent', { skip: process.platform !== 'linux' }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-no-display-')));
  const supervisor = createSupervisor();
  let manager;
  t.after(async () => {
    try { await supervisor.shutdown(); }
    finally {
      await manager?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  manager = await createChromeManager({ root, supervisor });
  const chromeBin = join(root, 'missing-browser');
  await assert.rejects(manager.start({ chromeBin, env: { DISPLAY: '', WAYLAND_DISPLAY: '' } }), /No Linux display.*--headless/);
  await assert.rejects(manager.start({ chromeBin, headless: true }), /Chrome binary not found/);
  assert.deepEqual(supervisor.status(), []);
  const journal = await openLaunchJournal(root);
  try { assert.deepEqual(journal.list(), []); }
  finally { journal.close(); }
});

test('a bare Chrome executable is resolved and version-probed using the caller PATH', { skip: process.platform !== 'linux' }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-launch-path-')));
  const supervisor = createSupervisor();
  const callerBin = join(root, 'caller bin');
  const emptyBin = join(root, 'empty bin');
  let manager;
  t.after(async () => {
    try { await supervisor.shutdown(); }
    finally {
      await manager?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  mkdirSync(callerBin);
  mkdirSync(emptyBin);
  const chromeBin = 'browser-tools-caller-path-fixture';
  writeFileSync(join(callerBin, chromeBin), '#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "not a Chrome version\\n"\n', { mode: 0o700 });
  manager = await createChromeManager({ root, supervisor });
  await assert.rejects(manager.start({ chromeBin, headless: true, env: { PATH: callerBin } }), /Cannot determine Chrome version/);
  await assert.rejects(manager.start({ chromeBin, headless: true, env: { PATH: emptyBin } }), /Chrome binary not found/);
  assert.deepEqual(supervisor.status(), []);
  const journal = await openLaunchJournal(root);
  try { assert.deepEqual(journal.list(), []); }
  finally { journal.close(); }
});

test('stop-all cancellation during Chrome readiness releases the browser and its journal', { skip: process.platform !== 'linux', timeout: 8000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bt-launch-cancel-')));
  const supervisor = createSupervisor();
  const manager = await createChromeManager({ root, supervisor });
  const journal = await openLaunchJournal(root);
  t.after(async () => {
    try { await supervisor.shutdown(); }
    finally { journal.close(); await manager.close(); rmSync(root, { force: true, recursive: true }); }
  });
  const chromeBin = join(root, 'fixture-chrome');
  writeFileSync(chromeBin, `#!/bin/sh
if [ "$1" = --version ]; then echo 'Chromium 157.0.0.0'; exit; fi
exec '${process.execPath.replaceAll("'", "'\\''")}' -e 'setInterval(() => {}, 60000)' -- "$@"
`, { mode: 0o700 });
  const launch = manager.start({ headless: true, chromeBin });
  const outcome = launch.then(() => null, (error) => error);
  let record;
  try {
    for (let i = 0; i < 80; i++) {
      [record] = journal.list();
      if (record?.pid) break;
      await delay(25);
    }
    assert(record?.pid, 'fixture must have a verified process before cancellation');
    const resume = manager.suspendLaunches();
    try {
      manager.requestStopAll();
      await supervisor.closeGroup(record.id);
      assert.match((await outcome)?.message, /Browser launch cancelled by stop --all/);
    } finally { resume(); }
    assert.equal(inspectProcess(record.pid), null);
    assert(!existsSync(record.userDataDir));
    assert.deepEqual(journal.list(), []);
  } finally {
    manager.suspendLaunches();
    await outcome;
  }
});

test('launch arguments retain sandbox and secret-store defaults, omit --enable-automation, and bind CDP to loopback', () => {
  const args = chromeLaunchArgs({ headless: true, userDataDir: '/fixture/fresh' });
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.equal(args.includes('--enable-automation'), false);
  assert.equal(args.some(arg => /no-sandbox|password-store|mock-keychain/.test(arg)), false);
});

test('macOS copied-profile launch disables KeychainKeyProviderUserDataDirProtection without affecting fresh or Linux launches', () => {
  const userDataDir = '/fixture/profile';
  const macCopied = chromeLaunchArgs({ userDataDir, profileName: 'Default', platform: 'darwin' });
  assert.ok(macCopied.includes('--disable-features=KeychainKeyProviderUserDataDirProtection'));
  assert.equal(macCopied.includes('--enable-automation'), false);

  const macFresh = chromeLaunchArgs({ userDataDir, platform: 'darwin' });
  assert.equal(macFresh.includes('--disable-features=KeychainKeyProviderUserDataDirProtection'), false);

  const linuxCopied = chromeLaunchArgs({ userDataDir, profileName: 'Default', platform: 'linux' });
  assert.equal(linuxCopied.includes('--disable-features=KeychainKeyProviderUserDataDirProtection'), false);
});

test('supervisor launch identity rejects prefix-matching ports, markers, and profile paths', () => {
  const record = { id: 'expected', port: 9222, userDataDir: '/tmp/browser tools/profile', marker: launchMarker('expected') };
  const argv = ['chrome', ...chromeLaunchArgs({ port: record.port, userDataDir: record.userDataDir }), record.marker];
  assert.equal(hasLaunchArguments(record, { argv }), true);
  for (const target of ['--remote-debugging-port=9222', record.marker, `--user-data-dir=${record.userDataDir}`]) {
    assert.equal(hasLaunchArguments(record, { argv: argv.map((arg) => arg === target ? `${arg}0` : arg) }), false);
  }
});

test('fixed-port readiness rejects remote, non-websocket and wrong-port endpoints before connection', async () => {
  for (const endpoint of ['ws://example.invalid:9222/devtools/browser/test', 'http://127.0.0.1:9222/devtools/browser/test', 'ws://127.0.0.1:9223/devtools/browser/test']) {
    assert.equal(await launchedEndpointMatches({ port: 9222, endpoint, state: {} }), false);
  }
});
