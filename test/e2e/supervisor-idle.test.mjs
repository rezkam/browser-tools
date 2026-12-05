import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { supervisorRequest, supervisorSocketPath } from '../../scripts/supervisor-ipc.mjs';
import { inspectProcess } from '../../scripts/supervisor-process.mjs';
import { guardBrowserProcesses } from '../helpers/browser-reaper.mjs';

const bin = fileURLToPath(new URL('../../bin/browser-tools.mjs', import.meta.url));
const exec = promisify(execFile);
const minute = 60_000;

for (const defaults of [false, true]) {
  const headlessMs = defaults ? 15 * minute : 5000;
  const headedMs = defaults ? 30 * minute : 7000;
  const pollMs = defaults ? 1000 : 100;
  test(`real Chrome: headed survives while headless expires (${defaults ? 'default wall-clock durations' : 'short idle override'})`, {
    skip: defaults && process.env.BROWSER_TOOLS_TEST_REAL_IDLE !== '1' ? 'set BROWSER_TOOLS_TEST_REAL_IDLE=1 for the 30-minute test' : false,
    timeout: headedMs + 120_000,
  }, async (t) => {
    const root = mkdtempSync(join(process.env.BROWSER_TOOLS_TEST_SCRATCH || tmpdir(), 'bt-idle-e2e-'));
    guardBrowserProcesses(t, root);
    const env = { ...process.env, BROWSER_TOOLS_CACHE_DIR: root, BROWSER_TOOLS_SESSION: '', BROWSER_TOOLS_MAX_BROWSERS: '2' };
    const path = supervisorSocketPath({ env });
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [bin, ...args], { env, timeout: 45_000 })).stdout);
    const inventory = async () => (await supervisorRequest(path, 'daemon.status')).sessions;
    const isSameProcess = ({ pid, identity }) => inspectProcess(pid)?.startIdentity === identity;
    const start = async (...args) => {
      const started = await cli('start', '--anchor-pid', String(process.pid), ...args);
      const identity = inspectProcess(started.pid)?.startIdentity;
      assert(identity, 'the launched Chrome has an observable process identity');
      assert(existsSync(started.userDataDir), 'the fresh profile exists');
      return { ...started, identity };
    };
    try {
      const headed = await start();
      const observeUntil = performance.now() + headedMs;
      const headless = await start('--headless', ...(defaults ? [] : ['--idle-ms', String(headlessMs)]));
      assert.notEqual(headed.id, headless.id, 'explicit starts create separate sessions');
      if (!defaults) {
        for (const selector of [['--session', headed.id], [`--session=${headed.id}`], [headed.id]]) {
          await assert.rejects(cli('stop', '--all', ...selector), { stderr: /Use --all without a session ID/ });
        }
        for (const command of [['stop'], ['status'], ['stop', '--status']]) {
          await assert.rejects(cli(...command, headed.id, '--session', headless.id), {
            stderr: /Conflicting positional session ID and --session/,
          });
        }
        assert.equal((await cli('status', headed.id, `--session=${headed.id}`)).id, headed.id);
        assert(isSameProcess(headed) && isSameProcess(headless), 'conflicting stop selectors must not stop either browser');
        const reported = await cli('stop', '--status', '--json');
        assert.deepEqual(reported.map(({ id }) => id).sort(), [headed.id, headless.id].sort());
        assert(isSameProcess(headed) && isSameProcess(headless), 'the status alias must not stop either browser');
        const { stdout } = await exec(process.execPath, [bin, 'status', '--stream'], { env, timeout: 5000 });
        const streamed = stdout.trim().split('\n').map((line) => JSON.parse(line));
        assert.deepEqual(streamed.pop(), { count: 2 });
        assert.deepEqual(streamed.map(({ session }) => session.id).sort(), [headed.id, headless.id].sort());
      }
      const inventoryStarted = performance.now();
      const admitted = await inventory();
      assert.equal(admitted.find(({ id }) => id === headed.id)?.idleMs, null);
      const headlessStatus = admitted.find(({ id }) => id === headless.id);
      assert.equal(headlessStatus?.idleMs, headlessMs);
      // The daemon sampled idleForMs after this request began, so this is a
      // conservative lower bound on when the idle timeout may take effect.
      const earliestExpiry = inventoryStarted + headlessMs - headlessStatus.idleForMs;
      for (const id of [headed.id, headless.id]) {
        assert.equal(admitted.find((item) => item.id === id)?.anchor?.pid, process.pid);
      }
      const headlessDeadline = performance.now() + headlessMs + 15_000;
      let sawHeadlessExpire = false;
      do {
        const sessions = await inventory();
        assert(sessions.some(({ id, closing }) => id === headed.id && !closing), 'headed session remains open');
        assert(isSameProcess(headed), 'original headed Chrome is still running');
        const headlessNow = sessions.find(({ id }) => id === headless.id);
        if (performance.now() < earliestExpiry) {
          assert(headlessNow && !headlessNow.closing && isSameProcess(headless), 'headless browser has not yet reached its idle timeout');
        }
        if (!sawHeadlessExpire && !headlessNow) {
          assert(!isSameProcess(headless), 'the expired headless browser exited');
          assert(!existsSync(headless.userDataDir), 'the expired headless profile was removed');
          sawHeadlessExpire = true;
          t.diagnostic('Headless idle teardown completed without touching the headed session');
        }
        if (sawHeadlessExpire && performance.now() >= observeUntil) break;
        assert(sawHeadlessExpire || performance.now() < headlessDeadline, 'headless browser exceeded its idle deadline and teardown grace');
        await delay(pollMs, undefined, { signal: t.signal });
      } while (true);
      assert(existsSync(headed.userDataDir), 'the headed profile remains in use');
    } finally {
      await cli('daemon', 'stop');
    }
  });
}
