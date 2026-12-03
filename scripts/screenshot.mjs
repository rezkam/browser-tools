#!/usr/bin/env node
/**
 * Take a screenshot of the active tab's viewport, full page, or one element.
 * Prints the file path so the agent can read it.
 *
 * Usage:
 *   scripts/screenshot.mjs
 *   scripts/screenshot.mjs --port 9223
 *   scripts/screenshot.mjs --full
 *   scripts/screenshot.mjs --viewport 375x667 --mobile
 *   scripts/screenshot.mjs --viewport 375x667 --scale 2 --selector 'table.results'
 *   scripts/screenshot.mjs --owner-token "$BROWSER_TOOLS_OWNER_TOKEN"
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { newScreenshotPath } from './supervisor-artifacts.mjs';
import { supervisorStateRoot } from './supervisor-ipc.mjs';
import { activePage, hasFlag, requiredOptionValue } from './browser-control.mjs';
import { withCliSession } from './session.mjs';
import { capturePage, parseViewport, pngSize } from './viewport.mjs';

try {
  const args = process.argv.slice(2);
  const fullPage = hasFlag(args, '--full');
  const selector = requiredOptionValue(args, '--selector', null);
  const viewport = parseViewport(args);
  const output = requiredOptionValue(args, '--output');
  if (fullPage && selector) throw new Error('Use only one of --full or --selector');

  await withCliSession(async (browser) => {
    const page = await activePage(browser);
    const filepath = output ? resolve(output) : newScreenshotPath(supervisorStateRoot());
    const image = await capturePage(page, { viewport, fullPage, selector });
    writeFileSync(filepath, image, { mode: 0o600, flag: 'wx' });
    const { width, height } = pngSize(image);
    console.error(`${width}x${height} px`);
    console.log(filepath);
  });
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
}
