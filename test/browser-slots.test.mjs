import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserToolsChromeBin } from '../scripts/browser-control.mjs';
import { createChromeManager, reserveBrowserSlot } from '../scripts/supervisor-chrome.mjs';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { chromeSessionEnv } from '../scripts/supervisor-ipc.mjs';

const chromeBin = process.env.BROWSER_TOOLS_CHROME_BIN || browserToolsChromeBin();
const skip = existsSync(chromeBin) ? false : `no Chrome at ${chromeBin}; set BROWSER_TOOLS_CHROME_BIN`;

function scratch(t, prefix) {
  const path = realpathSync(mkdtempSync(join(process.platform === 'linux' ? homedir() : tmpdir(), prefix)));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

test('browser slots are exclusive, waits are bounded, and an idle browser can give its slot up', async (t) => {
  const directory = scratch(t, 'bt-slots-');
  const first = await reserveBrowserSlot({ directory, slots: 1 });
  await assert.rejects(reserveBrowserSlot({ directory, slots: 1, waitMs: 300 }),
    /browser capacity reached: 1 supervised browsers are running for this user across all apps/);
  let asked = 0;
  const second = await reserveBrowserSlot({ directory, slots: 1, waitMs: 300, onFull: async () => { asked++; first(); return true; } });
  assert.equal(asked, 1);
  second();
  const freed = await reserveBrowserSlot({ directory, slots: 1, waitMs: 0 });
  freed();
  const controller = new AbortController();
  const held = await reserveBrowserSlot({ directory, slots: 1 });
  const waiting = reserveBrowserSlot({ directory, slots: 1, waitMs: 10_000, signal: controller.signal });
  controller.abort(new Error('client left'));
  await assert.rejects(waiting, /client left/);
  held();
});

test('the browser cap holds across daemons on different state roots', { skip }, async (t) => {
  const slots = scratch(t, 'bt-slots-shared-');
  const managers = [];
  for (const name of ['news', 'financial']) {
    const root = scratch(t, `bt-slots-${name}-`);
    const supervisor = createSupervisor({ maxBrowsers: 1 });
    const chrome = await createChromeManager({ root, supervisor, slotDirectory: slots, slotWaitMs: 500 });
    t.after(async () => { await supervisor.shutdown(); await chrome.close(); });
    managers.push({ supervisor, chrome });
  }
  const options = { headless: true, env: chromeSessionEnv(), chromeBin, idleMs: null };
  const started = await managers[0].chrome.start(options);
  await assert.rejects(managers[1].chrome.start(options), /browser capacity reached/);
  await managers[0].chrome.stopSession(started.id);
  const next = await managers[1].chrome.start(options);
  await managers[1].chrome.stopSession(next.id);
});
