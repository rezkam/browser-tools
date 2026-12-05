import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_MAX_MANAGED_BROWSERS, buildBrowserToolsConfig, maxManagedBrowsers } from '../scripts/browser-control.mjs';

test('the managed browser cap defaults to a small number and is configurable', () => {
  assert.equal(DEFAULT_MAX_MANAGED_BROWSERS, 5);

  const previous = process.env.BROWSER_TOOLS_MAX_BROWSERS;
  try {
    delete process.env.BROWSER_TOOLS_MAX_BROWSERS;
    assert.equal(maxManagedBrowsers(), 5);
    process.env.BROWSER_TOOLS_MAX_BROWSERS = '3';
    assert.equal(maxManagedBrowsers(), 3);
    process.env.BROWSER_TOOLS_MAX_BROWSERS = 'not-a-number';
    assert.equal(maxManagedBrowsers(), 5, 'an unparseable override falls back to the safe default');
    process.env.BROWSER_TOOLS_MAX_BROWSERS = '0';
    assert.equal(maxManagedBrowsers(), 5, 'a non-positive override falls back to the safe default');
  } finally {
    if (previous === undefined) delete process.env.BROWSER_TOOLS_MAX_BROWSERS;
    else process.env.BROWSER_TOOLS_MAX_BROWSERS = previous;
  }
});

test('the concurrency guardrails are documented where an agent will actually read them', () => {
  const skill = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf-8');
  const reference = readFileSync(new URL('../references/browser-control.md', import.meta.url), 'utf-8');

  for (const command of ['status', 'stop --all', 'gc']) {
    assert.ok(skill.includes(`browser-tools ${command}`), `SKILL.md must show ${command}`);
    assert.ok(reference.includes(`browser-tools ${command}`), `browser-control.md must document ${command}`);
  }
  assert.match(reference, /old browser port and owner options are ignored with a deprecation warning/);
  assert.match(reference, /## Concurrency limits/, 'the cap needs its own section, not a footnote');
  assert.match(reference, /BROWSER_TOOLS_MAX_BROWSERS/, 'the override must be discoverable');
  assert.ok(
    reference.includes(String(DEFAULT_MAX_MANAGED_BROWSERS)),
    'the documented cap must state the real default',
  );
  // The reuse rule changed; the old text promised the opposite and would mislead an agent.
  assert.ok(
    !/Starting without an explicit `--port` never reuses another listening browser/.test(reference),
    'the superseded "never reuses" ownership rule must not survive in the docs',
  );
});

test('a config refresh preserves a configured browser cap', () => {
  // Losing maxBrowsers on refresh silently returns the machine to the default cap.
  const built = buildBrowserToolsConfig({
    sourceDir: '/opt/fake-home/Library/Application Support/Google/Chrome',
    existing: { browser: { chromeBin: '/custom/Chrome', maxBrowsers: 12 } },
  });
  assert.equal(built.browser.maxBrowsers, 12, 'an explicit cap must survive --refresh');
  assert.equal(built.browser.chromeBin, '/custom/Chrome');

  const none = buildBrowserToolsConfig({
    sourceDir: '/opt/fake-home/Library/Application Support/Google/Chrome',
    existing: { browser: { chromeBin: '/custom/Chrome' } },
  });
  assert.ok(!('maxBrowsers' in none.browser), 'an unset cap must not be written as null');
});

test('a config refresh preserves a top-level browser cap too', () => {
  // browserToolsRuntimeConfig honours `{ "maxBrowsers": 12 }` at the top level as a compatibility
  // form, so a refresh that only looks at browser.maxBrowsers silently resets the cap.
  const built = buildBrowserToolsConfig({ sourceDir: '/opt/fake', existing: { maxBrowsers: 12 } });
  assert.equal(built.browser.maxBrowsers, 12, 'the legacy top-level cap must survive --refresh');

  const nested = buildBrowserToolsConfig({
    sourceDir: '/opt/fake',
    existing: { maxBrowsers: 12, browser: { maxBrowsers: 3 } },
  });
  assert.equal(nested.browser.maxBrowsers, 3, 'the nested value wins when both are present');
});
