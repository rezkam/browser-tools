import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { supervisorSocketPath } from '../scripts/supervisor-ipc.mjs';

const BIN = fileURLToPath(new URL('../bin/browser-tools.mjs', import.meta.url));

function run(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf-8', env: { ...process.env, BROWSER_TOOLS_SESSION: '', BROWSER_TOOLS_LEGACY: '1', ...env } });
}

test('no command prints usage to stderr and exits non-zero', () => {
  const result = run([]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: browser-tools <command>/);
});

test('--help prints usage and exits 0', () => {
  const result = run(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stderr, /Usage: browser-tools <command>/);
});

test('unknown command exits 1 with an actionable error', () => {
  const result = run(['bogus']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command: bogus/);
});

test('every dispatch table command names an existing usage line', () => {
  const result = run(['--help']);
  for (const name of ['start', 'status', 'stop', 'nav', 'eval', 'screenshot', 'record-gif', 'review-gif', 'record-har', 'extract-har', 'record-cdp', 'cdp', 'pick', 'scrape-page', 'extract-article', 'extensions', 'config']) {
    assert.match(result.stderr, new RegExp(`^  ${name}$`, 'm'), `--help should list "${name}"`);
  }
});

test('network capture commands expose actionable no-argument usage', () => {
  for (const [command, pattern] of [
    ['record-har', /Usage: browser-tools record-har/],
    ['extract-har', /Usage: browser-tools extract-har/],
    ['record-cdp', /Usage: browser-tools record-cdp/],
    ['cdp', /Usage: browser-tools cdp call/],
    ['extensions', /Usage: browser-tools extensions load\|update/],
  ]) {
    const result = run([command]);
    assert.equal(result.status, 1, `${command} should reject missing arguments`);
    assert.match(result.stderr, pattern);
  }
});

test('all recorders require a supervised session even when the legacy browser switch is set', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bin-recorder-status-test-'));
  try {
    for (const command of ['record-har', 'record-cdp', 'record-gif']) {
      const result = run([command, 'status', '--port', '9222', '--json'], { BROWSER_TOOLS_CACHE_DIR: tmp });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Deprecated port/);
      assert.match(result.stderr, /No browser for this process anchor/);
      const worker = run([command, 'worker'], { BROWSER_TOOLS_CACHE_DIR: tmp });
      assert.equal(worker.status, 1);
      assert.match(worker.stderr, new RegExp(`Usage: browser-tools ${command}`));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-gif without a GIF path prints usage and exits non-zero', () => {
  const result = run(['review-gif']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: browser-tools review-gif <meaningful\.gif>/);
});

test('default status ignores a deprecated port and does not select a legacy browser', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bin-default-status-'));
  try {
    const result = run(['status', '--port=9222', '--json'], { BROWSER_TOOLS_CACHE_DIR: tmp });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), []);
    assert.match(result.stderr, /Deprecated port/);
    const screenshot = run(['screenshot'], { BROWSER_TOOLS_CACHE_DIR: tmp });
    assert.equal(screenshot.status, 1);
    assert.match(screenshot.stderr, /No browser for this process anchor/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('stop --status reads an empty root without starting a daemon', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bin-stop-status-'));
  try {
    const env = { BROWSER_TOOLS_CACHE_DIR: tmp, BROWSER_TOOLS_BROWSER: '' };
    for (const flags of [['stop', '--status'], ['session', 'stop', '--status', '--json']]) {
      const result = run(flags, env);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), []);
    }
    const stream = run(['status', '--stream'], env);
    assert.equal(stream.status, 0, stream.stderr);
    assert.equal(stream.stdout, '{"count":0}\n');
    const mixed = run(['status', '--stream', '--json'], env);
    assert.equal(mixed.status, 1);
    assert.match(mixed.stderr, /Use --stream for global status/);
    for (const flag of ['--clean', '--all']) {
      const result = run(['stop', flag, '--status'], env);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Unknown option/);
    }
    assert(!existsSync(supervisorSocketPath({ env })));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('page scripts cannot use a deprecated owner token as a session selector', () => {
  const script = fileURLToPath(new URL('../scripts/eval.mjs', import.meta.url));
  const direct = spawnSync(process.execPath, [script, 'document.title', '--port', '9222'], {
    encoding: 'utf8', env: { ...process.env, BROWSER_TOOLS_SESSION: '', BROWSER_TOOLS_OWNER_TOKEN: 'fixture-token' },
  });
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /No supervised session selected/);
});

test('start parses only supervised options even when the old switch is set', () => {
  const result = run(['start', '--port', '65407', '--agent-id', 'obsolete', '--anchor-pid', '0']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Deprecated port/);
  assert.match(result.stderr, /Invalid --anchor-pid/);
});
