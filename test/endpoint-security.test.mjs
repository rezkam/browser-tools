import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserWSEndpoint, launchedEndpointMatches } from '../scripts/browser-control.mjs';
import { discoverChromeSourceDir } from '../scripts/browser-platform.mjs';
import { hasLaunchArguments, launchMarker } from '../scripts/supervisor-process.mjs';

const record = { id: 'fixture', port: 19455, userDataDir: '/fixture/Chrome Profile', marker: launchMarker('fixture') };
const argv = ['chrome', `--remote-debugging-port=${record.port}`, `--user-data-dir=${record.userDataDir}`, record.marker];

function probe({ port = record.port, endpoint = `ws://127.0.0.1:${port}/devtools/browser/fixture`, listeners, processes = new Map(), verifyListener = (pid) => hasLaunchArguments(record, processes.get(pid) ?? {}) } = {}) {
  return launchedEndpointMatches({ port, endpoint, verifyListener, ...(listeners ? { listeningPids: () => listeners } : {}) });
}

test('endpoint verifier rejects non-managed local listeners without opening a WebSocket', { timeout: 3000 }, async (t) => {
  let connected = false;
  const server = createServer(() => { connected = true; });
  server.on('upgrade', () => { connected = true; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal(await probe({ port: server.address().port }), false);
  assert.equal(connected, false);
});

test('the Chrome version probe never follows a redirect off its original endpoint', { timeout: 5000 }, async (t) => {
  let requests = 0;
  const destination = createServer((_request, response) => {
    requests++;
    response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:19455/devtools/browser/fixture' }));
  });
  const origin = createServer((_request, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${destination.address().port}/fixture` }).end();
  });
  for (const server of [destination, origin]) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
  }
  assert.equal(await browserWSEndpoint(origin.address().port), null);
  assert.equal(requests, 0);
});

test('every listener needs verified launch arguments; embedded flags are not separate arguments', async () => {
  const processes = new Map([[4242, { argv }], [9999, { argv: ['node', '--message=' + argv.slice(1).join(' ')] }]]);
  assert.equal(await probe({ listeners: [4242], processes }), true);
  assert.equal(await probe({ listeners: [], processes }), false);
  assert.equal(await probe({ listeners: [4242, 9999], processes }), false);
  assert.equal(await probe({ listeners: [9999], processes }), false);
  assert.equal(await launchedEndpointMatches({ port: record.port, endpoint: `ws://127.0.0.1:${record.port}/devtools/browser/fixture`, listeningPids: () => [4242] }), false);
});

test('unsafe WebSocket authority is rejected even with a verified listener', async () => {
  const host = `127.0.0.1:${record.port}`;
  for (const endpoint of [`ws://${host}/devtools/browser/test#fragment`, `ws://user@${host}/devtools/browser/test`, `ws://example.invalid:${record.port}/devtools/browser/test`, `http://${host}/devtools/browser/test`, 'ws://127.0.0.1:19451/devtools/browser/test']) {
    assert.equal(await probe({ endpoint, listeners: [4242], verifyListener: () => true }), false);
  }
});

test('bare snap PATH override selects snap profile even when native profile exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'bt-bare-snap-'));
  try {
    mkdirSync(join(root, '.config', 'chromium'), { recursive: true });
    mkdirSync(join(root, 'snap', 'chromium', 'common', 'chromium'), { recursive: true });
    writeFileSync(join(root, 'chromium'), '#!/bin/sh\nexec snap run chromium "$@"\n', { mode: 0o755 });
    assert.equal(discoverChromeSourceDir({ chromeBin: 'chromium', platform: 'linux', env: { PATH: root }, home: root }), join(root, 'snap', 'chromium', 'common', 'chromium'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
