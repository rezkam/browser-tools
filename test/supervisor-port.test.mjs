import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/browser-tools.mjs', import.meta.url));

test('concurrent supervisors with distinct state roots launch on distinct ports', { timeout: 45000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bt-port-race-'));
  const chrome = join(root, 'fixture.mjs');
  writeFileSync(chrome, `#!/usr/bin/env node
import { createServer } from 'node:http';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const port = Number(process.argv.find(arg => arg.startsWith('--remote-debugging-port=')).split('=')[1]);
const barrier = new URL('./barrier', import.meta.url);
appendFileSync(barrier, port + '\\n');
for (let i = 0; readFileSync(barrier, 'utf8').trim().split('\\n').length < 2; i++) {
  if (i === 200) throw new Error('Second launch did not reach the barrier');
  await delay(50);
}
const server = createServer((request, response) => {
  if (request.url !== '/json/version') return response.writeHead(404).end();
  response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fixture' }));
});
server.on('error', () => setInterval(() => {}, 1000));
server.listen(port, '127.0.0.1');
`, { mode: 0o700 });
  const roots = ['one', 'two'];
  const run = (lane, ...args) => exec(process.execPath, [bin, ...args], { timeout: 30000, env: {
    ...process.env, DISPLAY: process.env.DISPLAY || ':fixture', BROWSER_TOOLS_SESSION: '',
    BROWSER_TOOLS_CACHE_DIR: join(root, lane), BROWSER_TOOLS_CONFIG_DIR: join(root, 'config'),
    // The browser cap holds across state roots, so both daemons need room for one browser each.
    BROWSER_TOOLS_CHROME_BIN: chrome, BROWSER_TOOLS_MAX_BROWSERS: '2', BROWSER_TOOLS_SLOT_DIR: join(root, 'slots'),
  } });
  try {
    await Promise.all(roots.map(lane => run(lane, 'daemon', 'start')));
    const results = await Promise.allSettled(roots.map(lane => run(lane, 'start', '--anchor-pid', String(process.pid))));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const browsers = results.map(result => JSON.parse(result.value.stdout));
    assert.notEqual(browsers[0].port, browsers[1].port);
  } finally {
    const stopped = await Promise.allSettled(roots.map(lane => run(lane, 'daemon', 'stop')));
    if (stopped.every(result => result.status === 'fulfilled')) rmSync(root, { force: true, recursive: true });
  }
});
