import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRebrowserConfig, rebrowserConfig } from '../scripts/rebrowser-config.mjs';

const bin = fileURLToPath(new URL('../bin/browser-tools.mjs', import.meta.url));

test('pinned browser client configuration rejects conflicting and unknown settings', () => {
  assert.deepEqual(assertRebrowserConfig({}), rebrowserConfig);
  assert.deepEqual(assertRebrowserConfig(rebrowserConfig), rebrowserConfig);
  for (const [key, value] of Object.entries(rebrowserConfig)) {
    assert.throws(() => assertRebrowserConfig({ [key]: `${value}invalid` }), new RegExp(key));
  }
  assert.throws(() => assertRebrowserConfig({ REBROWSER_PATCHES_UNKNOWN: '1' }), /REBROWSER_PATCHES_UNKNOWN/);
});

test('daemon rejects a conflicting client environment before starting', () => {
  const result = spawnSync(process.execPath, [bin, 'daemon', 'run'], {
    env: { ...process.env, REBROWSER_PATCHES_RUNTIME_FIX_MODE: '0' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported browser client configuration: REBROWSER_PATCHES_RUNTIME_FIX_MODE/);
});
