import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { chromeLaunchArgs } from '../scripts/browser-control.mjs';

const require = createRequire(import.meta.url);

test('the Puppeteer API resolves to the pinned Rebrowser backend', () => {
  const backend = require('puppeteer-core/package.json');
  assert.equal(backend.name, 'rebrowser-puppeteer-core');
  assert.equal(backend.version, '25.16.0');
  assert.equal(require('../package.json').engines.node, backend.engines.node);
});

test('extension debugging is explicit and fixed at browser launch', () => {
  const userDataDir = '/fixture/profile';
  assert.equal(chromeLaunchArgs({ userDataDir }).includes('--enable-unsafe-extension-debugging'), false);
  assert.ok(chromeLaunchArgs({ userDataDir, extensionDebugging: true }).includes('--enable-unsafe-extension-debugging'));
});
