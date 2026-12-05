import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SQLITE_AVAILABLE = (() => {
  try { return spawnSync('sqlite3', ['--version'], { encoding: 'utf-8' }).status === 0; }
  catch { return false; }
})();
import {
  DEFAULT_PORT,
  CACHE_DIR,
  CHROME_SRC,
  FRESH_PROFILE_DIR,
  PROFILE_DST,
  PROFILE_SYNC_STATE_FILE,
  activeChromeProfiles,
  browserToolsConfigFile,
  browserToolsProfilesConfigFile,
  browserToolsRuntimeConfig,
  browserToolsChromeBin,
  buildBrowserToolsConfig,
  buildChromeProfilesConfig,
  ensureBrowserToolsConfig,
  ensureChromeProfilesConfig,
  isPortOccupied,
  activePage,
  chromeLaunchArgs,
  chromeUserAgentForMajor,
  googleCookieDeleteSql,
  stripGoogleIdentityFromProfileCopy,
  fileExists,
  hasFlag,
  normalizePort,
  optionValue,
  parsePositiveIntegerOption,
  parsePort,
  dedicatedPage,
  profileSyncItems,
  profileSyncRsyncCommands,
  readBrowserToolsConfig,
  readChromeProfilesConfig,
  requiredOptionValue,
  resolveChromeProfileReference,
  resolveStartProfileName,
  resolveTaskProfile,
  setTaskProfiles,
  copyChromeProfile,
  timestampedTmpPath,
  validateProfileName,
  launchHeadlessChromeApp,
  waitForChromeReady,
  writeChromeProfilesConfig,
} from '../scripts/browser-control.mjs';

// The tests name their own Chrome binary and source directory; the machine's choice must not override them.
delete process.env.BROWSER_TOOLS_CHROME_BIN;
delete process.env.BROWSER_TOOLS_CHROME_SOURCE_DIR;

test('optionValue, hasFlag, parsePort, and normalizePort define the shared CLI surface', () => {
  const args = ['--profile', 'Work Profile', '--sync', '--port', '9333'];

  assert.equal(optionValue(args, '--profile'), 'Work Profile');
  assert.equal(optionValue(args, '--sync'), true);
  assert.equal(optionValue(args, '--missing', 'fallback'), 'fallback');
  assert.equal(hasFlag(args, '--sync'), true);
  assert.equal(parsePort(args), 9333);
  assert.equal(normalizePort(undefined), DEFAULT_PORT);

  assert.throws(() => normalizePort(0), /Invalid --port value/);
  assert.throws(() => normalizePort(70000), /Invalid --port value/);
  assert.throws(() => normalizePort('abc'), /Invalid --port value/);
});

test('parsePositiveIntegerOption accepts only present positive integer option values', () => {
  assert.equal(parsePositiveIntegerOption([], '--chars', 5000), 5000);
  assert.equal(parsePositiveIntegerOption(['--chars', '6000'], '--chars', 5000), 6000);

  assert.throws(() => parsePositiveIntegerOption(['--chars'], '--chars', 5000), /Missing --chars value/);
  assert.throws(() => parsePositiveIntegerOption(['--chars', 'abc'], '--chars', 5000), /Invalid --chars value/);
  assert.throws(() => parsePositiveIntegerOption(['--chars', '--port', '9223'], '--chars', 5000), /Missing --chars value/);
  assert.throws(() => parsePositiveIntegerOption(['--chars', '0'], '--chars', 5000), /Invalid --chars value/);
});

test('value option parsers reject missing and option-like values', () => {
  assert.throws(() => parsePort(['--port']), /Missing value after --port/);
  assert.throws(() => parsePort(['--port', '--owner-token', 'token-a']), /Missing value after --port/);
  assert.throws(() => requiredOptionValue(['--profile', '--sync'], '--profile', null), /Missing value after --profile/);
  assert.throws(() => requiredOptionValue(['--config-dir'], '--config-dir', undefined), /Missing value after --config-dir/);
});

test('private Browser Tools config discovers profiles, active profiles, and task preferences outside the repo', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-config-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const configDir = join(tmp, '.agents', 'browser-tools');
  try {
    mkdirSync(sourceDir, { recursive: true });
    const personalAccount = ['person', 'example.test'].join('@');
    const workAccount = ['work', 'example.test'].join('@');
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Personal', user_name: personalAccount, gaia_name: 'Person' },
          'Profile 1': { name: 'Work', user_name: workAccount, gaia_name: 'Worker' },
        },
        last_active_profiles: ['Profile 1'],
      },
    }), 'utf-8');

    const config = buildBrowserToolsConfig({ sourceDir });
    assert.equal(config.profiles.Default.name, 'Personal');
    assert.equal(config.aliases.Work, 'Profile 1');
    assert.equal(config.aliases[workAccount], 'Profile 1');
    assert.equal(config.directories.chromeSourceDir, sourceDir);
    assert.match(config.directories.cacheDir, /pi-browser-tools$/);
    assert.equal(config.browser.chromeBin, browserToolsChromeBin());

    ensureBrowserToolsConfig({ configDir, sourceDir });
    assert.equal(existsSync(browserToolsConfigFile(configDir)), true);
    const cached = JSON.parse(readFileSync(browserToolsConfigFile(configDir), 'utf-8'));
    assert.equal(cached.profiles['Profile 1'].account, workAccount);
    assert.equal(cached.profiles['Profile 1'].lastActive, true);
    assert.equal(cached.directories.chromeSourceDir, sourceDir);

    cached.directories.cacheDir = '~/custom-browser-cache';
    cached.directories.artifactDir = '~/custom-browser-artifacts';
    cached.browser.chromeBin = '~/Applications/Chrome Test';
    writeFileSync(browserToolsConfigFile(configDir), JSON.stringify(cached, null, 2), 'utf-8');
    const runtimeConfig = browserToolsRuntimeConfig({ configDir });
    assert.match(runtimeConfig.cacheDir, /custom-browser-cache$/);
    assert.match(runtimeConfig.artifactDir, /custom-browser-artifacts$/);
    assert.match(runtimeConfig.chromeBin, /Applications\/Chrome Test$/);

    const previousConfigDir = process.env.BROWSER_TOOLS_CONFIG_DIR;
    process.env.BROWSER_TOOLS_CONFIG_DIR = configDir;
    try {
      assert.equal(browserToolsConfigFile(null), join(configDir, 'config.json'));
      ensureBrowserToolsConfig({ configDir: null, sourceDir, refresh: true });
      assert.equal(existsSync(browserToolsConfigFile(null)), true);
    } finally {
      if (previousConfigDir === undefined) delete process.env.BROWSER_TOOLS_CONFIG_DIR;
      else process.env.BROWSER_TOOLS_CONFIG_DIR = previousConfigDir;
    }

    assert.deepEqual(activeChromeProfiles({ configDir, sourceDir }).map((profile) => profile.folder), ['Profile 1']);
    assert.equal(resolveChromeProfileReference('Work', { configDir, sourceDir }), 'Profile 1');

    const taskProfile = setTaskProfiles('finance', ['Work', 'Default'], { configDir, sourceDir });
    assert.deepEqual(taskProfile.profiles, ['Profile 1', 'Default']);
    assert.equal(resolveTaskProfile('finance', { configDir, sourceDir }), 'Profile 1');
    assert.deepEqual(
      resolveStartProfileName({ taskName: 'missing-task', defaultProfileName: 'Default', configDir, sourceDir }),
      { requestedProfileName: 'Default', resolvedProfileName: 'Default', source: 'default' },
    );
    assert.deepEqual(
      resolveStartProfileName({ profileName: 'Work', taskName: 'finance', defaultProfileName: 'Default', configDir, sourceDir }),
      { requestedProfileName: 'Work', resolvedProfileName: 'Profile 1', source: 'explicit' },
    );
    const preserved = ensureBrowserToolsConfig({ configDir, sourceDir, refresh: true });
    assert.equal(preserved.taskProfiles.finance.defaultProfile, 'Profile 1');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Browser Tools config JSON parse errors fail loudly without overwrite', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-config-json-test-'));
  const configDir = join(tmp, '.agents', 'browser-tools');
  try {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(browserToolsConfigFile(configDir), '{ bad json', 'utf-8');

    assert.throws(() => readBrowserToolsConfig({ configDir }), /Failed to parse JSON file .*config\.json/);
    assert.throws(() => ensureBrowserToolsConfig({ configDir, refresh: true }), /Failed to parse JSON file .*config\.json/);
    assert.equal(readFileSync(browserToolsConfigFile(configDir), 'utf-8'), '{ bad json');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('refresh with a custom config dir scans that config source directory by default', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-config-refresh-test-'));
  const customSourceDir = join(tmp, 'Custom Chrome');
  const wrongSourceDir = join(tmp, 'Wrong Chrome');
  const customConfigDir = join(tmp, 'custom-config');
  const wrongConfigDir = join(tmp, 'wrong-config');
  const previousConfigDir = process.env.BROWSER_TOOLS_CONFIG_DIR;
  try {
    mkdirSync(customSourceDir, { recursive: true });
    mkdirSync(wrongSourceDir, { recursive: true });
    writeFileSync(join(customSourceDir, 'Local State'), JSON.stringify({
      profile: { info_cache: { Default: { name: 'Custom Source' } }, last_active_profiles: ['Default'] },
    }), 'utf-8');
    writeFileSync(join(wrongSourceDir, 'Local State'), JSON.stringify({
      profile: { info_cache: { Default: { name: 'Wrong Source' } }, last_active_profiles: ['Default'] },
    }), 'utf-8');

    ensureBrowserToolsConfig({ configDir: wrongConfigDir, sourceDir: wrongSourceDir });
    process.env.BROWSER_TOOLS_CONFIG_DIR = wrongConfigDir;
    ensureBrowserToolsConfig({ configDir: customConfigDir, sourceDir: customSourceDir });

    writeFileSync(join(customSourceDir, 'Local State'), JSON.stringify({
      profile: { info_cache: { Default: { name: 'Custom Refreshed' } }, last_active_profiles: ['Default'] },
    }), 'utf-8');

    const refreshed = ensureBrowserToolsConfig({ configDir: customConfigDir, refresh: true });
    assert.equal(refreshed.profiles.Default.name, 'Custom Refreshed');
    assert.equal(refreshed.directories.chromeSourceDir, customSourceDir);
  } finally {
    if (previousConfigDir === undefined) delete process.env.BROWSER_TOOLS_CONFIG_DIR;
    else process.env.BROWSER_TOOLS_CONFIG_DIR = previousConfigDir;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('legacy Browser Tools profile config exports stay as compatibility aliases', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-legacy-config-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const configDir = join(tmp, '.agents', 'browser-tools');
  try {
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Default' },
        },
        last_active_profiles: ['Default'],
      },
    }), 'utf-8');

    assert.equal(browserToolsProfilesConfigFile(configDir), browserToolsConfigFile(configDir));
    assert.equal(typeof CHROME_SRC, 'string');
    if (process.platform === 'darwin') assert.equal(CHROME_SRC.endsWith(join('Google', 'Chrome')), true);
    assert.equal(FRESH_PROFILE_DIR, join(CACHE_DIR, 'chrome-fresh'));
    assert.equal(PROFILE_SYNC_STATE_FILE, join(CACHE_DIR, 'chrome-profile-sync.json'));

    const built = buildChromeProfilesConfig({ sourceDir });
    writeChromeProfilesConfig(built, { configDir });
    assert.deepEqual(readChromeProfilesConfig({ configDir }).profiles.Default, built.profiles.Default);
    assert.equal(ensureChromeProfilesConfig({ configDir, sourceDir }).profiles.Default.lastActive, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('profile sync fails fast when rsync exits non-zero', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-profile-sync-fail-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const destDir = join(tmp, 'chrome-data');
  const cacheDir = join(tmp, 'cache');
  const binDir = join(tmp, 'bin');
  const previousPath = process.env.PATH;
  const previousCacheDir = process.env.BROWSER_TOOLS_CACHE_DIR;
  try {
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(join(sourceDir, 'Default'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Default' } } } }), 'utf-8');
    const rsyncPath = join(binDir, 'rsync');
    writeFileSync(rsyncPath, '#!/bin/sh\nexit 7\n', 'utf-8');
    chmodSync(rsyncPath, 0o755);
    process.env.PATH = `${binDir}:${previousPath}`;
    process.env.BROWSER_TOOLS_CACHE_DIR = cacheDir;

    assert.throws(() => copyChromeProfile('Default', { sourceDir, destDir, includeGoogle: true }), /rsync failed for Local State: exit status 7/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCacheDir === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = previousCacheDir;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('profile sync names rsync when it is not installed', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-profile-sync-no-rsync-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const previousPath = process.env.PATH;
  try {
    mkdirSync(join(sourceDir, 'Default'), { recursive: true });
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Default' } } } }), 'utf-8');
    process.env.PATH = join(tmp, 'empty-bin');

    assert.throws(
      () => copyChromeProfile('Default', { sourceDir, destDir: join(tmp, 'chrome-data'), includeGoogle: true }),
      /Copying a Chrome profile requires rsync\. Install it with/,
    );
  } finally {
    process.env.PATH = previousPath;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('profile sync fails when requested Chrome profile folder is missing', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-profile-sync-missing-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const destDir = join(tmp, 'chrome-data');
  const cacheDir = join(tmp, 'cache');
  const previousCacheDir = process.env.BROWSER_TOOLS_CACHE_DIR;
  try {
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Default' } } } }), 'utf-8');
    process.env.BROWSER_TOOLS_CACHE_DIR = cacheDir;

    assert.throws(() => profileSyncRsyncCommands('Default', { sourceDir, destDir, checkExists: true }), /Chrome profile folder not found/);
    assert.throws(() => copyChromeProfile('Default', { sourceDir, destDir, includeGoogle: true }), /Chrome profile folder not found/);
  } finally {
    if (previousCacheDir === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = previousCacheDir;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('profile sync fails fast when rsync is terminated by signal', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-profile-sync-signal-test-'));
  const sourceDir = join(tmp, 'Chrome');
  const destDir = join(tmp, 'chrome-data');
  const cacheDir = join(tmp, 'cache');
  const binDir = join(tmp, 'bin');
  const previousPath = process.env.PATH;
  const previousCacheDir = process.env.BROWSER_TOOLS_CACHE_DIR;
  try {
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(join(sourceDir, 'Default'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(sourceDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Default' } } } }), 'utf-8');
    const rsyncPath = join(binDir, 'rsync');
    writeFileSync(rsyncPath, '#!/bin/sh\nkill -TERM $$\n', 'utf-8');
    chmodSync(rsyncPath, 0o755);
    process.env.PATH = `${binDir}:${previousPath}`;
    process.env.BROWSER_TOOLS_CACHE_DIR = cacheDir;

    assert.throws(() => copyChromeProfile('Default', { sourceDir, destDir, includeGoogle: true }), /rsync failed for Local State: terminated by signal SIGTERM/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCacheDir === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = previousCacheDir;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('profile sync plan is allow-listed to auth and browser state, not whole profile data', () => {
  const commands = profileSyncRsyncCommands('Work Profile', {
    sourceDir: '/chrome-source',
    destDir: '/cache/chrome-data',
  });
  const commandArgs = commands.map((command) => command.args);
  const copiedItems = commands.map((command) => command.item);

  assert.deepEqual(commandArgs[0], ['-a', '/chrome-source/Local State', '/cache/chrome-data/']);
  assert.ok(copiedItems.includes('Cookies'));
  assert.ok(copiedItems.includes('Account Web Data'));
  assert.ok(copiedItems.includes('Safe Browsing Cookies'));
  assert.ok(copiedItems.includes('Local Storage'));
  assert.ok(copiedItems.includes('Session Storage'));
  assert.ok(copiedItems.includes('Preferences'));
  assert.ok(copiedItems.includes('Secure Preferences'));

  const joinedArgs = commandArgs.flat().join('\n');
  assert.match(joinedArgs, /\/chrome-source\/Work Profile\/Cookies/);
  assert.match(joinedArgs, /\/cache\/chrome-data\/Work Profile\/Local Storage/);
  assert.doesNotMatch(joinedArgs, /\/chrome-source\/Work Profile\/$/);
  assert.doesNotMatch(joinedArgs, /Service Worker/);
  assert.doesNotMatch(joinedArgs, /IndexedDB/);
  assert.doesNotMatch(joinedArgs, /Cache/);
  assert.match(joinedArgs, /\/chrome-source\/Work Profile\/Extensions/);
  assert.match(joinedArgs, /\/chrome-source\/Work Profile\/Local Extension Settings/);
  assert.doesNotMatch(joinedArgs, /Reporting and NEL/);

  assert.deepEqual(profileSyncItems().find((item) => item.path === 'Cookies'), { path: 'Cookies', type: 'file' });
  assert.deepEqual(profileSyncItems().find((item) => item.path === 'Trust Tokens'), { path: 'Trust Tokens', type: 'file' });
  assert.equal(validateProfileName('Profile 1'), 'Profile 1');
  assert.throws(() => validateProfileName('../Default'), /Invalid Chrome profile folder name/);
  assert.throws(() => validateProfileName('nested/profile'), /Invalid Chrome profile folder name/);
});

test('stripGoogleIdentityFromProfileCopy records errors when sqlite3 is unavailable', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'strip-fail-'));
  try {
    const profileDir = join(tmp, 'Default');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'Cookies'), 'not-a-real-db');
    // A failed strip must be observable (drives the abort that protects the source Google session).
    const result = stripGoogleIdentityFromProfileCopy(profileDir, { sqlite3Bin: join(tmp, 'no-such-sqlite3') });
    assert.ok(result.errors.length > 0, 'a missing sqlite3 binary must be recorded as an error');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('chromeLaunchArgs requires the selected sandbox and distinguishes fresh and cloned profiles', () => {
  assert.throws(() => chromeLaunchArgs(), /requires a user data directory/);
  const fresh = chromeLaunchArgs({ port: 9223, userDataDir: '/fixture/fresh' });
  const clone = chromeLaunchArgs({ port: 9224, userDataDir: '/fixture/clone', profileName: 'Work Profile' });
  assert.ok(fresh.includes('--remote-debugging-port=9223'));
  assert.ok(fresh.includes('--user-data-dir=/fixture/fresh'));
  assert.ok(clone.includes('--remote-debugging-port=9224'));
  assert.ok(clone.includes('--user-data-dir=/fixture/clone'));
  assert.ok(clone.includes('--profile-directory=Work Profile'));
  assert(!fresh.some((arg) => arg.startsWith('--profile-directory=')));
  for (const args of [fresh, clone]) {
    assert.ok(args.includes('--disable-sync'));
    assert(!args.includes('--disable-extensions'));
    assert(!args.includes('--headless=new'));
  }
});

test('chromeUserAgentForMajor builds a normal Chrome UA without the headless marker', () => {
  const ua = chromeUserAgentForMajor(150);
  assert.match(ua, /Chrome\/150\.0\.0\.0 Safari\/537\.36$/);
  // The whole point of the override is to not look like headless.
  assert.equal(/Headless/i.test(ua), false);
  // No machine-specific data belongs in the UA template.
  assert.equal(chromeUserAgentForMajor(0), null);
  assert.equal(chromeUserAgentForMajor(null), null);
  assert.equal(chromeUserAgentForMajor('abc'), null);
});

test('chromeLaunchArgs adds new headless only when requested', () => {
  const headlessArgs = chromeLaunchArgs({ port: 9225, profileName: 'Work Profile', userDataDir: '/fixture/profile', headless: true });
  assert.ok(headlessArgs.includes('--headless=new'));
  // Old --headless is a separate engine that ignores extensions, so it must never appear.
  assert.equal(headlessArgs.includes('--headless'), false);
  assert.equal(headlessArgs.includes('--headless=old'), false);
  assert.ok(headlessArgs.includes('--profile-directory=Work Profile'));

  // When a UA override is supplied (headless launches pass one), it is present browser-wide.
  const ua = chromeUserAgentForMajor(150);
  const maskedArgs = chromeLaunchArgs({ port: 9226, userDataDir: '/fixture/profile', headless: true, userAgent: ua });
  assert.ok(maskedArgs.includes(`--user-agent=${ua}`));
  // A windowed launch supplies no override, so it keeps the real Chrome UA untouched.
  const windowedArgs = chromeLaunchArgs({ port: 9227, userDataDir: '/fixture/profile' });
  assert.equal(windowedArgs.some((arg) => arg.startsWith('--user-agent=')), false);

});

test('googleCookieDeleteSql covers the Google ecosystem without matching lookalikes', () => {
  const sql = googleCookieDeleteSql();
  assert.match(sql, /DELETE FROM cookies/i);
  assert.match(sql, /host_key='google\.com'/);
  assert.match(sql, /host_key LIKE '%\.google\.com'/);
  assert.match(sql, /host_key='youtube\.com'/);
  assert.match(sql, /host_key='doubleclick\.net'/);
  assert.match(sql, /host_key='google\.dev'/);
  // Country search domains and the Google-owned .google gTLD, matched by leading-dot patterns only.
  assert.match(sql, /host_key LIKE '%\.google\.__'/);
  assert.match(sql, /host_key LIKE '%\.google\.co\.__'/);
  assert.match(sql, /host_key LIKE '%\.google'/);
  // Every domain must use exact or leading-dot matching, so a dotless suffix (which would catch
  // notgoogle.com) must never appear.
  assert.doesNotMatch(sql, /LIKE '%google\.com'/);
});

test('stripGoogleIdentityFromProfileCopy removes the Google ecosystem while keeping other logins', { skip: SQLITE_AVAILABLE ? false : 'sqlite3 not available' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'strip-google-test-'));
  try {
    const profileDir = join(tmp, 'Default');
    mkdirSync(join(profileDir, 'Network'), { recursive: true });
    const googleHosts = ['.google.com', 'accounts.google.com', '.youtube.com', '.google.se', '.doubleclick.net', 'googleusercontent.com', 'ai.google.dev', 'codeassist.google'];
    const keepHosts = ['.wsj.com', 'x.com', 'notgoogle.com', '.notgoogle.se', 'x.notgoogle'];
    const values = [...googleHosts, ...keepHosts].map((h) => `('${h}','c','x')`).join(',');
    const seed = `CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT); INSERT INTO cookies VALUES ${values};`;
    const cookiesDb = join(profileDir, 'Cookies');
    const networkCookiesDb = join(profileDir, 'Network', 'Cookies');
    assert.equal(spawnSync('sqlite3', [cookiesDb, seed]).status, 0);
    assert.equal(spawnSync('sqlite3', [networkCookiesDb, seed]).status, 0);
    const webDataDb = join(profileDir, 'Web Data');
    assert.equal(spawnSync('sqlite3', [webDataDb, "CREATE TABLE token_service (service TEXT, token TEXT); INSERT INTO token_service VALUES('google','secret');"]).status, 0);

    const result = stripGoogleIdentityFromProfileCopy(profileDir);
    assert.deepEqual(result.errors, []);
    assert.equal(result.cookieDbs.length, 2);
    assert.equal(result.webDataCleared, true);

    for (const db of [cookiesDb, networkCookiesDb]) {
      const hosts = spawnSync('sqlite3', [db, 'SELECT host_key FROM cookies;'], { encoding: 'utf-8' })
        .stdout.trim().split('\n').filter(Boolean);
      assert.deepEqual(hosts.sort(), [...keepHosts].sort(), `only non-Google logins should remain, got ${JSON.stringify(hosts)}`);
      for (const g of googleHosts) assert.equal(hosts.includes(g), false, `${g} should be removed`);
    }
    const tokenCount = spawnSync('sqlite3', [webDataDb, 'SELECT COUNT(*) FROM token_service;'], { encoding: 'utf-8' }).stdout.trim();
    assert.equal(tokenCount, '0');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('activePage and dedicatedPage concentrate page selection behavior', async () => {
  const created = [];
  const existing = [
    { url: () => 'https://first.example.test' },
    { url: () => 'https://target.example.test/path' },
  ];
  const browser = {
    pages: async () => existing,
    newPage: async () => {
      const page = {
        visited: [],
        url: () => 'about:blank',
        goto: async (url) => page.visited.push(url),
      };
      created.push(page);
      return page;
    },
  };

  assert.equal(await activePage(browser), existing[1]);
  assert.equal(await dedicatedPage(browser, (url) => url.includes('target')), existing[1]);

  const page = await dedicatedPage(browser, (url) => url.includes('missing'), 'https://created.example.test');
  assert.equal(page, created[0]);
  assert.deepEqual(page.visited, ['https://created.example.test']);
});

test('timestampedTmpPath and fileExists support screenshot and artifact behavior without browser side effects', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-control-test-'));
  try {
    const file = join(tmp, 'artifact.txt');
    writeFileSync(file, 'hello', 'utf-8');
    assert.equal(fileExists(file), true);
    assert.equal(fileExists(join(tmp, 'missing.txt')), false);

    const screenshotPath = timestampedTmpPath('bad prefix / spaces', '.png');
    assert.match(screenshotPath, /bad-prefix---spaces-.*\.png$/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('port probes detect an occupied port even when it is not a CDP endpoint', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'browser-port-occupancy-test-'));
  const previousCacheDir = process.env.BROWSER_TOOLS_CACHE_DIR;
  const server = createServer((socket) => socket.destroy());
  try {
    process.env.BROWSER_TOOLS_CACHE_DIR = tmp;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const occupiedPort = address.port;

    assert.equal(await isPortOccupied(occupiedPort), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousCacheDir === undefined) delete process.env.BROWSER_TOOLS_CACHE_DIR;
    else process.env.BROWSER_TOOLS_CACHE_DIR = previousCacheDir;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('the NSWorkspace helper leaves the event loop responsive and requires an exact PID', { timeout: 5000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bt-workspace-helper-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const release = join(root, 'release');
  writeFileSync(join(root, 'osascript'), `#!/bin/sh
[ "$1" = -l ] && [ "$2" = JavaScript ] && [ "$4" = '/Fixture Chrome.app' ] && [ "$5" = '--fixture-argument' ] || exit 2
n=0
while [ ! -f "$FIXTURE_RELEASE" ]; do
  [ "$n" -lt 100 ] || exit 3
  n=$((n + 1))
  /bin/sleep 0.02
done
printf '%s\\n' "$FIXTURE_RESULT"
`, { mode: 0o700 });
  const options = { platform: 'darwin', chromeBin: '/Fixture Chrome.app/Contents/MacOS/Chrome', args: ['--fixture-argument'],
    env: { PATH: root, FIXTURE_RELEASE: release, FIXTURE_RESULT: '12345' } };
  const result = launchHeadlessChromeApp(options);
  await new Promise((resolve) => setImmediate(resolve));
  writeFileSync(release, '');
  assert.deepEqual(await result, { pid: 12345 });
  await assert.rejects(launchHeadlessChromeApp({ ...options, env: { ...options.env, FIXTURE_RESULT: '12345 extra' } }), /no process PID was returned/);
  assert.equal(await launchHeadlessChromeApp({ ...options, chromeBin: '/fixture/chrome' }), null);
});

test('Chrome readiness preserves the abort reason while a version response is stalled', { timeout: 5000 }, async () => {
  const request = Promise.withResolvers();
  const server = createHttpServer((req) => request.resolve(req.url));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controller = new AbortController();
  const reason = new Error('test launch cancelled');
  try {
    const probe = waitForChromeReady(server.address().port, { timeoutMs: 20_000, probeTimeoutMs: 10_000, signal: controller.signal });
    const rejected = assert.rejects(probe, (error) => error === reason);
    assert.equal(await request.promise, '/json/version');
    controller.abort(reason);
    await rejected;
  } finally {
    controller.abort(reason);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('waitForChromeReady respects the hard timeout', async () => {
  const startedAt = Date.now();
  const ready = await waitForChromeReady(65528, {
    timeoutMs: 75,
    intervalMs: 10,
    probeTimeoutMs: 10,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(ready, false);
  assert.ok(elapsedMs < 1000, `expected a short hard timeout, got ${elapsedMs}ms`);
});
