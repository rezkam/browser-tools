import { execFile, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { createRequire } from 'node:module';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertRebrowserConfig } from './rebrowser-config.mjs';
import { discoverChromeBinary, discoverChromeSourceDir, chromePlatformToken } from './browser-platform.mjs';

export const DEFAULT_PORT = 9222;
export const CONNECT_PROBE_TIMEOUT_MS = 3000;
export const PORT_OCCUPANCY_PROBE_TIMEOUT_MS = 250;
export const CHROME_READY_TIMEOUT_MS = 15000;
export const CHROME_READY_PROBE_TIMEOUT_MS = 250;
export const DEFAULT_CHROME_BIN = discoverChromeBinary() || (process.platform === 'linux' ? 'google-chrome' : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
export const DEFAULT_CHROME_SRC = discoverChromeSourceDir({ chromeBin: DEFAULT_CHROME_BIN }) || join(homedir(), '.config', 'google-chrome');
export const DEFAULT_CACHE_DIR = join(homedir(), '.cache', 'pi-browser-tools');
export const DEFAULT_ARTIFACT_DIR = tmpdir();

// Legacy path constants are retained for older scripts that imported the pre-config Browser Tools API.
// New runtime code should use browserToolsRuntimeConfig() and path helpers so env and private config overrides are honored.
export const CHROME_BIN = DEFAULT_CHROME_BIN;
export const CHROME_SRC = DEFAULT_CHROME_SRC;
export const CACHE_DIR = DEFAULT_CACHE_DIR;
export const PROFILE_DST = join(CACHE_DIR, 'chrome-data');
export const FRESH_PROFILE_DIR = join(CACHE_DIR, 'chrome-fresh');
export const PROFILE_SYNC_STATE_FILE = join(CACHE_DIR, 'chrome-profile-sync.json');
// Concurrency guardrails. A managed Chrome costs roughly 800 MB across a browser process and its
// helpers, so an unbounded fan-out of `start` calls exhausts memory long before it exhausts ports.
// The cap is deliberately small: agents should reuse or stop a browser, not accumulate them.
export const DEFAULT_MAX_MANAGED_BROWSERS = 5;
export const MAX_BROWSERS_ENV = 'BROWSER_TOOLS_MAX_BROWSERS';
export function agentConfigRoot() {
  return process.env.AGENT_CONFIG_DIR || join(homedir(), '.agents');
}

export function browserToolsConfigDir() {
  return process.env.BROWSER_TOOLS_CONFIG_DIR || join(agentConfigRoot(), 'browser-tools');
}

function resolveBrowserToolsConfigDir(configDir = browserToolsConfigDir()) {
  return configDir || browserToolsConfigDir();
}

export function browserToolsConfigFile(configDir = browserToolsConfigDir()) {
  return join(resolveBrowserToolsConfigDir(configDir), 'config.json');
}

// Compatibility alias for the earlier Chrome profiles config file name.
export function browserToolsProfilesConfigFile(configDir = browserToolsConfigDir()) {
  return browserToolsConfigFile(configDir);
}

export function expandHomePath(value) {
  if (!value || typeof value !== 'string') return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return value;
}

export function browserToolsRuntimeConfig({ configDir = browserToolsConfigDir() } = {}) {
  const effectiveConfigDir = resolveBrowserToolsConfigDir(configDir);
  const config = safeReadJson(browserToolsConfigFile(effectiveConfigDir)) || {};
  const chromeBin = expandHomePath(process.env.BROWSER_TOOLS_CHROME_BIN || config.browser?.chromeBin || config.chromeBin || discoverChromeBinary() || DEFAULT_CHROME_BIN);
  return {
    configDir: effectiveConfigDir,
    configFile: browserToolsConfigFile(effectiveConfigDir),
    chromeBin,
    chromeSourceDir: expandHomePath(process.env.BROWSER_TOOLS_CHROME_SOURCE_DIR || config.directories?.chromeSourceDir || config.sourceDir || discoverChromeSourceDir({ chromeBin }) || DEFAULT_CHROME_SRC),
    cacheDir: expandHomePath(process.env.BROWSER_TOOLS_CACHE_DIR || config.directories?.cacheDir || DEFAULT_CACHE_DIR),
    artifactDir: expandHomePath(process.env.BROWSER_TOOLS_ARTIFACT_DIR || config.directories?.artifactDir || DEFAULT_ARTIFACT_DIR),
    maxBrowsers: config.browser?.maxBrowsers ?? config.maxBrowsers ?? null,
  };
}

export function browserToolsChromeBin(options = {}) {
  return browserToolsRuntimeConfig(options).chromeBin;
}

export function browserToolsChromeSourceDir(options = {}) {
  return browserToolsRuntimeConfig(options).chromeSourceDir;
}

export function browserToolsCacheDir(options = {}) {
  return browserToolsRuntimeConfig(options).cacheDir;
}

export function browserToolsArtifactDir(options = {}) {
  return browserToolsRuntimeConfig(options).artifactDir;
}

const PROFILE_SYNC_ITEMS = [
  { path: 'Cookies', type: 'file' },
  { path: 'Cookies-journal', type: 'file' },
  { path: 'Network/Cookies', type: 'file' },
  { path: 'Network/Cookies-journal', type: 'file' },
  { path: 'Network/Network Persistent State', type: 'file' },
  { path: 'Account Web Data', type: 'file' },
  { path: 'Account Web Data-journal', type: 'file' },
  { path: 'Web Data', type: 'file' },
  { path: 'Web Data-journal', type: 'file' },
  { path: 'Safe Browsing Cookies', type: 'file' },
  { path: 'Safe Browsing Cookies-journal', type: 'file' },
  { path: 'Preferences', type: 'file' },
  { path: 'Secure Preferences', type: 'file' },
  { path: 'Local Storage', type: 'dir' },
  { path: 'Session Storage', type: 'dir' },
  { path: 'Storage', type: 'dir' },
  { path: 'TransportSecurity', type: 'file' },
  { path: 'Trust Tokens', type: 'file' },
  { path: 'Extension Cookies', type: 'file' },
  { path: 'Extension Cookies-journal', type: 'file' },
  { path: 'Extensions', type: 'dir' },
  { path: 'Extension State', type: 'dir' },
  { path: 'Extension Rules', type: 'dir' },
  { path: 'Extension Scripts', type: 'dir' },
  { path: 'DNR Extension Rules', type: 'dir' },
  { path: 'Local Extension Settings', type: 'dir' },
  { path: 'Managed Extension Settings', type: 'dir' },
  { path: 'Sync Extension Settings', type: 'dir' },
];

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writePrivateFile(file, content) {
  writeFileSync(file, content, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best effort. The owner token is not written in plain text, but state still belongs to one local agent.
  }
}

export function optionValue(args, name, fallback = null) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) return true;
  return value;
}

export function requiredOptionValue(args, name, fallback = null) {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing value after ${name}`);
  return value;
}

export function parsePositiveIntegerOption(args, name, fallback) {
  const value = optionValue(args, name, fallback);
  if (value === fallback) return fallback;
  if (value === true) throw new Error(`Missing ${name} value: expected a positive integer`);

  const normalized = String(value).trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new Error(`Invalid ${name} value: expected a positive integer, got "${value}"`);
  }

  return Number.parseInt(normalized, 10);
}

export function hasFlag(args, name) {
  return args.includes(name);
}

export function normalizePort(value = DEFAULT_PORT) {
  const port = Number.parseInt(String(value ?? DEFAULT_PORT), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid --port value: ${value}`);
  }
  return port;
}

export function parsePort(args, fallback = DEFAULT_PORT) {
  return normalizePort(requiredOptionValue(args, '--port', fallback));
}

export async function browserWSEndpoint(port = DEFAULT_PORT, timeoutMs = CONNECT_PROBE_TIMEOUT_MS, signal) {
  signal?.throwIfAborted();
  const normalizedPort = normalizePort(port);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const res = await fetch(`http://127.0.0.1:${normalizedPort}/json/version`, { signal: probeSignal, redirect: 'error' });
    if (!res.ok) return null;
    const data = await res.json();
    signal?.throwIfAborted();
    return data.webSocketDebuggerUrl ?? null;
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Detect any local listener, not just a responsive CDP endpoint. A normal Chrome
 * can occupy the preferred debugging port without exposing a usable
 * /json/version response, and launching against that port otherwise fails only
 * after the full readiness timeout. Unexpected probe errors are treated as
 * occupied so an uncertain port is never handed to Chrome.
 */
function tcpListenerOnHost(port, host, timeoutMs) {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host, port });
    let state = { phase: 'connecting' };
    const finish = (occupied) => {
      if (state.phase === 'settled') return;
      state = { phase: 'settled', occupied };
      socket.destroy();
      resolvePromise(occupied);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', (error) => {
      const code = error && typeof error === 'object' ? error.code : undefined;
      finish(!['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT', 'ENOTSUP'].includes(code));
    });
    socket.setTimeout(timeoutMs, () => finish(true));
  });
}

export async function isPortOccupied(port = DEFAULT_PORT, timeoutMs = PORT_OCCUPANCY_PROBE_TIMEOUT_MS) {
  const normalizedPort = normalizePort(port);
  const [ipv4, ipv6] = await Promise.all([
    tcpListenerOnHost(normalizedPort, '127.0.0.1', timeoutMs),
    tcpListenerOnHost(normalizedPort, '::1', timeoutMs),
  ]);
  return ipv4 || ipv6;
}

export function listeningPidsForPort(port, { timeoutMs = 3000, platform = process.platform } = {}) {
  const normalizedPort = normalizePort(port);
  if (platform === 'darwin') {
    const result = spawnSync('lsof', ['-nP', `-iTCP:${normalizedPort}`, '-sTCP:LISTEN', '-Fp'], {
      encoding: 'utf-8',
      timeout: timeoutMs,
    });
    if (result.error || result.status !== 0 || !result.stdout) return [];
    const pids = new Set();
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line.startsWith('p')) continue;
      const pid = Number.parseInt(line.slice(1), 10);
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
    return [...pids];
  }
  if (platform === 'linux') {
    const targetHexPort = normalizedPort.toString(16).toUpperCase().padStart(4, '0');
    const inodes = new Set();
    for (const procNetFile of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let content;
      try { content = readFileSync(procNetFile, 'utf-8'); } catch { continue; }
      for (const line of content.split(/\r?\n/).slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 10) continue;
        const localAddress = fields[1];
        const socketState = fields[3];
        const inode = fields[9];
        if (socketState !== '0A' || !inode || inode === '0') continue;
        const colonIndex = localAddress.lastIndexOf(':');
        if (colonIndex < 0) continue;
        if (localAddress.slice(colonIndex + 1).toUpperCase() === targetHexPort) {
          inodes.add(inode);
        }
      }
    }
    if (!inodes.size) return [];
    const inodeByTarget = new Map([...inodes].map((inode) => [`socket:[${inode}]`, inode]));
    const matchedInodes = new Set();
    const pids = new Set();
    let procEntries;
    try { procEntries = readdirSync('/proc'); } catch { return []; }
    for (const entry of procEntries) {
      if (!/^\d+$/.test(entry)) continue;
      const fdDir = `/proc/${entry}/fd`;
      let fds;
      try { fds = readdirSync(fdDir); } catch { continue; }
      for (const fd of fds) {
        try {
          const matched = inodeByTarget.get(readlinkSync(`${fdDir}/${fd}`));
          if (matched) {
            matchedInodes.add(matched);
            pids.add(Number.parseInt(entry, 10));
          }
        } catch {
          // Process exited or fd is unreadable.
        }
      }
    }
    // Fail closed if any listening socket on this port could not be attributed to an inspectable PID.
    if (matchedInodes.size !== inodes.size) return [];
    return [...pids];
  }
  return [];
}

// Fixed-port Chromium need not write DevToolsActivePort. A loopback URL alone is
// not ownership proof: verify from the OS socket table that every process listening
// on this port matches our managed launch arguments, without needing --enable-automation.
export async function launchedEndpointMatches({
  port,
  endpoint,
  timeoutMs = 3000,
  listeningPids = (p) => listeningPidsForPort(p, { timeoutMs }),
  verifyListener,
}) {
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.hash || url.username || url.password || url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || Number(url.port) !== Number(port) || !url.pathname.startsWith('/devtools/browser/')) return false;
  if (typeof verifyListener !== 'function') return false;
  const pids = listeningPids(port);
  return Array.isArray(pids) && pids.length > 0 && pids.every(verifyListener);
}

export async function waitForChromeEndpoint(
  port = DEFAULT_PORT,
  { timeoutMs = CHROME_READY_TIMEOUT_MS, intervalMs = 250, probeTimeoutMs = CHROME_READY_PROBE_TIMEOUT_MS, signal } = {},
) {
  signal?.throwIfAborted();
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const remainingMs = Math.max(1, deadline - performance.now());
    const endpoint = await browserWSEndpoint(port, Math.min(probeTimeoutMs, remainingMs), signal);
    if (endpoint) return endpoint;
    const sleepMs = Math.min(intervalMs, Math.max(0, deadline - performance.now()));
    if (sleepMs > 0) await delay(sleepMs, undefined, { signal }).catch((error) => {
      signal?.throwIfAborted();
      throw error;
    });
  }
  return null;
}

export async function waitForChromeReady(
  port = DEFAULT_PORT,
  options = {},
) {
  return Boolean(await waitForChromeEndpoint(port, options));
}

export function profileCopyReady(profileName, profileDataDir) {
  if (!profileName || !profileDataDir) return false;
  const profileDir = join(profileDataDir, profileName);
  return existsSync(profileDataDir) &&
    existsSync(join(profileDataDir, 'Local State')) &&
    existsSync(profileDir) &&
    profileAuthStateReady(profileDir);
}

export function profileAuthStateReady(profileDir) {
  return existsSync(join(profileDir, 'Cookies')) ||
    existsSync(join(profileDir, 'Network', 'Cookies')) ||
    existsSync(join(profileDir, 'Local Storage'));
}

export function validateProfileName(profileName) {
  if (!profileName || typeof profileName !== 'string') throw new Error('Missing Chrome profile folder name');
  if (profileName.includes('/') || profileName.includes('\\') || profileName === '.' || profileName === '..') {
    throw new Error(`Invalid Chrome profile folder name: ${profileName}`);
  }
  return profileName;
}

function safeReadJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      throw new Error(`Failed to parse JSON file ${file}: ${error.message}`, { cause: error });
    }
    throw new Error(`Failed to read JSON file ${file}: ${error.message}`, { cause: error });
  }
}

function profileEntry(folder, info = {}) {
  return {
    folder,
    name: info.name || folder,
    account: info.user_name || null,
    gaiaName: info.gaia_name || null,
    lastUsed: Boolean(info.active_time),
    lastActive: false,
  };
}

export function discoverChromeProfiles({ sourceDir = browserToolsChromeSourceDir() } = {}) {
  const localState = safeReadJson(join(sourceDir, 'Local State'));
  const infoCache = localState?.profile?.info_cache || {};
  const lastActiveProfiles = new Set(localState?.profile?.last_active_profiles || []);
  const profiles = Object.entries(infoCache)
    .map(([folder, info]) => ({ ...profileEntry(folder, info), lastActive: lastActiveProfiles.has(folder) }))
    .sort((a, b) => a.folder.localeCompare(b.folder, undefined, { numeric: true }));

  if (profiles.length) return profiles;
  if (!existsSync(sourceDir)) return [];

  return readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((folder) => folder === 'Default' || /^Profile \d+$/.test(folder))
    .filter((folder) => existsSync(join(sourceDir, folder, 'Preferences')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((folder) => profileEntry(folder));
}

function buildAliases(profiles) {
  const aliasCandidates = new Map();
  for (const profile of profiles) {
    for (const alias of [profile.folder, profile.name, profile.account, profile.gaiaName].filter(Boolean)) {
      const key = String(alias).trim();
      if (!key) continue;
      if (!aliasCandidates.has(key)) aliasCandidates.set(key, new Set());
      aliasCandidates.get(key).add(profile.folder);
    }
  }

  const aliases = {};
  for (const [alias, folders] of aliasCandidates.entries()) {
    if (folders.size === 1) aliases[alias] = [...folders][0];
  }
  return aliases;
}

export function buildBrowserToolsConfig({ sourceDir = browserToolsChromeSourceDir(), existing = null } = {}) {
  const profiles = discoverChromeProfiles({ sourceDir });
  const existingDirectories = existing?.directories || {};
  const existingBrowser = existing?.browser || {};
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    sourceDir,
    directories: {
      chromeSourceDir: existingDirectories.chromeSourceDir || sourceDir,
      cacheDir: existingDirectories.cacheDir || browserToolsCacheDir(),
      artifactDir: existingDirectories.artifactDir || browserToolsArtifactDir(),
    },
    browser: {
      chromeBin: existingBrowser.chromeBin || browserToolsChromeBin(),
      // Only carry an explicitly configured cap. Writing a default here would freeze the value and
      // silently override a later change to the built-in limit.
      // browserToolsRuntimeConfig also honours a legacy top-level maxBrowsers, so carry that form
      // through too. Nested wins when both exist, matching how the value is read.
      ...(() => {
        const cap = existingBrowser.maxBrowsers ?? existing?.maxBrowsers;
        return cap === undefined || cap === null ? {} : { maxBrowsers: cap };
      })(),
    },
    profiles: Object.fromEntries(profiles.map((profile) => [profile.folder, profile])),
    aliases: buildAliases(profiles),
    taskProfiles: existing?.taskProfiles || {},
  };
}

// Compatibility wrappers for the earlier Chrome profiles config API.
// Keep them as direct aliases to the Browser Tools config layer.
export function buildChromeProfilesConfig(options = {}) {
  return buildBrowserToolsConfig(options);
}

export function readBrowserToolsConfig({ configDir = browserToolsConfigDir() } = {}) {
  return safeReadJson(browserToolsConfigFile(resolveBrowserToolsConfigDir(configDir)));
}

export function readChromeProfilesConfig(options = {}) {
  return readBrowserToolsConfig(options);
}

export function writeBrowserToolsConfig(config, { configDir = browserToolsConfigDir() } = {}) {
  const effectiveConfigDir = resolveBrowserToolsConfigDir(configDir);
  mkdirSync(effectiveConfigDir, { recursive: true });
  writePrivateFile(browserToolsConfigFile(effectiveConfigDir), `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

export function writeChromeProfilesConfig(config, options = {}) {
  return writeBrowserToolsConfig(config, options);
}

export function ensureBrowserToolsConfig({ configDir = browserToolsConfigDir(), sourceDir = undefined, refresh = false } = {}) {
  const effectiveConfigDir = resolveBrowserToolsConfigDir(configDir);
  const existing = readBrowserToolsConfig({ configDir: effectiveConfigDir });
  if (!refresh && existing?.version === 1 && existing.profiles && existing.aliases && existing.taskProfiles && existing.directories && existing.browser) return existing;
  const effectiveSourceDir = sourceDir ?? browserToolsChromeSourceDir({ configDir: effectiveConfigDir });
  return writeBrowserToolsConfig(buildBrowserToolsConfig({ sourceDir: effectiveSourceDir, existing }), { configDir: effectiveConfigDir });
}

export function ensureChromeProfilesConfig(options = {}) {
  return ensureBrowserToolsConfig(options);
}

export function activeChromeProfiles(options = {}) {
  const config = ensureBrowserToolsConfig(options);
  return Object.values(config.profiles || {}).filter((profile) => profile.lastActive);
}

export function resolveChromeProfileReference(profileRef, { configDir = browserToolsConfigDir(), sourceDir = undefined, refresh = false } = {}) {
  validateProfileName(profileRef);
  const config = ensureBrowserToolsConfig({ configDir, sourceDir, refresh });
  const profiles = config.profiles || {};
  const aliases = config.aliases || {};
  if (profiles[profileRef]) return validateProfileName(profileRef);
  if (aliases[profileRef]) return validateProfileName(aliases[profileRef]);

  const wanted = profileRef.toLowerCase();
  const matches = Object.values(profiles).filter((profile) => [
    profile.folder,
    profile.name,
    profile.account,
    profile.gaiaName,
  ].filter(Boolean).some((value) => String(value).toLowerCase() === wanted));

  const folders = [...new Set(matches.map((profile) => profile.folder))];
  if (folders.length === 1) return validateProfileName(folders[0]);
  if (folders.length > 1) throw new Error(`Ambiguous Chrome profile reference: ${profileRef}. Use the Chrome profile folder name.`);

  return validateProfileName(profileRef);
}

export function setTaskProfiles(taskName, profileRefs, { configDir = browserToolsConfigDir(), sourceDir = undefined } = {}) {
  if (!taskName || typeof taskName !== 'string') throw new Error('Missing task name');
  const profiles = profileRefs.map((profileRef) => resolveChromeProfileReference(profileRef, { configDir, sourceDir }));
  if (!profiles.length) throw new Error('At least one --profile is required');
  const config = ensureBrowserToolsConfig({ configDir, sourceDir });
  config.taskProfiles = config.taskProfiles || {};
  config.taskProfiles[taskName] = {
    profiles,
    defaultProfile: profiles[0],
    updatedAt: new Date().toISOString(),
  };
  writeBrowserToolsConfig(config, { configDir });
  return config.taskProfiles[taskName];
}

export function taskProfileConfig(taskName, { configDir = browserToolsConfigDir(), sourceDir = undefined } = {}) {
  if (!taskName) return null;
  const config = ensureBrowserToolsConfig({ configDir, sourceDir });
  return config.taskProfiles?.[taskName] || null;
}

export function resolveTaskProfile(taskName, options = {}) {
  const entry = taskProfileConfig(taskName, options);
  return entry?.defaultProfile || entry?.profiles?.[0] || null;
}

export function resolveStartProfileName({
  profileName = null,
  taskName = null,
  defaultProfileName = null,
  configDir = browserToolsConfigDir(),
  sourceDir = undefined,
  refresh = false,
} = {}) {
  const taskProfileName = !profileName && taskName ? resolveTaskProfile(taskName, { configDir, sourceDir }) : null;
  const requestedProfileName = profileName || taskProfileName || defaultProfileName || null;
  const resolvedProfileName = requestedProfileName ? resolveChromeProfileReference(requestedProfileName, { configDir, sourceDir, refresh }) : null;
  return {
    requestedProfileName,
    resolvedProfileName,
    source: profileName ? 'explicit' : (taskProfileName ? 'task' : (defaultProfileName ? 'default' : 'fresh')),
  };
}

export function profileSyncItems() {
  return PROFILE_SYNC_ITEMS.map((item) => ({ ...item }));
}

export function profileSyncRsyncCommands(profileName, { sourceDir = browserToolsChromeSourceDir(), destDir, checkExists = false } = {}) {
  const safeProfileName = validateProfileName(profileName);
  const sourceProfileDir = join(sourceDir, safeProfileName);
  const destProfileDir = join(destDir, safeProfileName);
  const commands = [];

  if (checkExists) {
    let sourceProfileStat = null;
    try {
      sourceProfileStat = statSync(sourceProfileDir);
    } catch {
      throw new Error(`Chrome profile folder not found: ${sourceProfileDir}`);
    }
    if (!sourceProfileStat.isDirectory()) {
      throw new Error(`Chrome profile folder is not a directory: ${sourceProfileDir}`);
    }
  }

  const localStateSource = join(sourceDir, 'Local State');
  if (!checkExists || existsSync(localStateSource)) {
    commands.push({ args: ['-a', localStateSource, `${destDir}/`], dest: destDir, item: 'Local State' });
  }

  for (const item of PROFILE_SYNC_ITEMS) {
    const sourcePath = join(sourceProfileDir, item.path);
    if (checkExists && !existsSync(sourcePath)) continue;

    const destPath = join(destProfileDir, item.path);
    if (item.type === 'dir') {
      commands.push({ args: ['-a', '--delete', `${sourcePath}/`, `${destPath}/`], dest: destPath, item: item.path });
    } else {
      commands.push({ args: ['-a', sourcePath, `${dirname(destPath)}/`], dest: dirname(destPath), item: item.path });
    }
  }

  return commands;
}

export function packageInstallHint(name, platform = process.platform) {
  return platform === 'darwin'
    ? `Install it with: brew install ${name}`
    : `Install it with your package manager, for example: sudo apt-get install ${name}`;
}

export function copyChromeProfile(profileName, { sourceDir, destDir, includeGoogle }) {
  const commands = profileSyncRsyncCommands(profileName, { sourceDir, destDir, checkExists: true });

  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  chmodSync(destDir, 0o700);
  const results = [];
  const copiedItems = [];
  for (const command of commands) {
    mkdirSync(command.dest, { recursive: true, mode: 0o700 });
    const result = spawnSync('rsync', command.args, { stdio: 'inherit' });
    if (result.error?.code === 'ENOENT') throw new Error(`Copying a Chrome profile requires rsync. ${packageInstallHint('rsync')}`);
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`rsync failed for ${command.item}: terminated by signal ${result.signal}`);
    if (result.status !== 0) throw new Error(`rsync failed for ${command.item}: exit status ${result.status}`);
    results.push(result);
    copiedItems.push(command.item);
  }

  removeChromeProfileLocks(destDir);
  // Default: remove the Google session from the clone so a live copy cannot fork the source profile's
  // rotating Google session token and log the source Chrome out. Opt back in with includeGoogle.
  const googleStrip = includeGoogle ? null : stripGoogleIdentityFromProfileCopy(join(destDir, profileName));
  const googleStripOk = includeGoogle ? true : !(googleStrip?.errors?.length);
  // A default start that could not strip Google would launch a clone still carrying the source Google
  // session, which is exactly the logout risk this excludes. Fail loudly instead of launching it.
  if (!includeGoogle && !googleStripOk) {
    rmSync(destDir, { recursive: true, force: true });
    const detail = googleStrip.errors.map((entry) => entry.error).join('; ');
    throw new Error(
      `Could not strip the Google identity from the clone (${detail}). Refusing to launch, because the source Google session would be at risk. Ensure sqlite3 is available, or pass --include-google if you intend to use Google.`,
    );
  }
  const rsyncStatuses = results.map((result) => result.status);
  return {
    profileName,
    profileDir: destDir,
    sourceDir,
    syncedAt: new Date().toISOString(),
    rsyncStatus: rsyncStatuses.length ? Math.max(...rsyncStatuses) : 0,
    rsyncStatuses,
    copiedItems,
    includeGoogle,
    googleStrip,
    googleStripOk,
    syncScope: includeGoogle ? 'auth-minimal' : 'auth-minimal-no-google',
  };
}

// Registrable domains for Google account services and Google-owned properties whose cookies carry,
// share, or can re-establish the Google session. Account services (Gmail, Drive, Docs, Photos, Play,
// Cloud, Gemini, and so on) are all subdomains of google.com, so they are covered by that entry.
// Add new Google services here to keep the default exclusion comprehensive.
export const GOOGLE_IDENTITY_DOMAINS = [
  'google.com', 'google.dev', 'youtube.com', 'youtu.be', 'ytimg.com', 'googlevideo.com',
  'googleusercontent.com', 'gstatic.com', 'googleapis.com',
  'gmail.com', 'googlemail.com', 'blogger.com', 'blogspot.com',
  'doubleclick.net', 'google-analytics.com', 'googletagmanager.com',
  'googlesyndication.com', 'googleadservices.com',
  'withgoogle.com', 'google.org', 'android.com', 'goo.gl',
];

// SQL that removes Google-ecosystem cookies from a copied Cookies database. host_key is stored in
// plain text, so this needs no decryption. Each domain matches as an exact host or a leading-dot
// suffix, and the Google country-search patterns require a leading dot, so lookalikes such as
// notgoogle.com or notgoogle.se can never match.
export function googleCookieDeleteSql() {
  const clauses = [];
  for (const domain of GOOGLE_IDENTITY_DOMAINS) {
    const escaped = domain.replace(/'/g, "''");
    clauses.push(`host_key='${escaped}'`);
    clauses.push(`host_key LIKE '%.${escaped}'`);
  }
  // Google country search domains (.google.se, .google.co.uk, .google.com.au).
  clauses.push("host_key LIKE '%.google.__'");
  clauses.push("host_key LIKE '%.google.co.__'");
  clauses.push("host_key LIKE '%.google.com.__'");
  // The .google gTLD is owned entirely by Google (for example blog.google, codeassist.google).
  clauses.push("host_key LIKE '%.google'");
  return `DELETE FROM cookies WHERE ${clauses.join(' OR ')};`;
}

// Remove the Google session from a copied profile so a live clone cannot reconcile with Google and
// fork the source profile's rotating session token (which logs the source Chrome out). Deletes Google
// cookies from the copied Cookies databases and clears the Google OAuth refresh token from Web Data.
// Best effort and non-decrypting: it only touches plain-text columns of the copied databases.
export function stripGoogleIdentityFromProfileCopy(profileDir, { sqlite3Bin = 'sqlite3' } = {}) {
  const result = { cookieDbs: [], webDataCleared: false, errors: [] };
  const runSql = (db, sql) => {
    const r = spawnSync(sqlite3Bin, [db, sql], { encoding: 'utf-8' });
    if (r.error) return r.error.message;
    if (r.status !== 0) return (r.stderr || `sqlite3 exited ${r.status}`).trim();
    return null;
  };
  for (const rel of ['Cookies', join('Network', 'Cookies')]) {
    const db = join(profileDir, rel);
    if (!existsSync(db)) continue;
    const error = runSql(db, googleCookieDeleteSql());
    if (error) result.errors.push({ db, error });
    else result.cookieDbs.push(db);
  }
  const webData = join(profileDir, 'Web Data');
  if (existsSync(webData)) {
    // token_service holds the account OAuth refresh token; dropping it stops the clone re-minting a session.
    const error = runSql(webData, 'DELETE FROM token_service;');
    if (error && !/no such table/i.test(error)) result.errors.push({ db: webData, error });
    else result.webDataCleared = true;
  }
  return result;
}

export function removeChromeProfileLocks(profileDir) {
  if (!existsSync(profileDir)) return;
  const lockNames = new Set(['SingletonLock', 'SingletonSocket', 'SingletonCookie']);
  const stack = [profileDir];

  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = join(current, entry.name);
      if (lockNames.has(entry.name)) {
        rmSync(entryPath, { force: true });
        continue;
      }
      if (entry.isDirectory()) stack.push(entryPath);
    }
  }
}

export function chromeLaunchArgs({ port = DEFAULT_PORT, profileName = null, userDataDir, headless = false, userAgent = null, extensionDebugging = false, platform = process.platform } = {}) {
  const normalizedPort = normalizePort(port);
  if (typeof userDataDir !== 'string' || !userDataDir) throw new TypeError('Chrome launch requires a user data directory');
  const args = [
    `--remote-debugging-port=${normalizedPort}`,
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
  ];
  // Chrome 158+ on macOS disables v10 keychain decryption for non-default user-data-dir launches
  // and switches to a directory-salted v11 key, wiping copied profile cookies on startup. Disable
  // that protection for copied profiles so cloned sessions keep their decrypted v10 cookies.
  if (platform === 'darwin' && profileName) {
    args.push('--disable-features=KeychainKeyProviderUserDataDirProtection');
  }
  // New headless runs the full browser (extensions and the copied profile still load) without opening
  // a window. Old --headless is a separate lightweight engine that ignores extensions, so keep =new.
  // Bot defenses reject navigator.webdriver and headless Chrome's default 800x600 screen, so a
  // headless launch hides the automation flag and reports a common desktop display.
  if (headless) args.push('--headless=new', '--disable-blink-features=AutomationControlled', '--window-size=1920,1040', '--screen-info={1920x1080}');
  if (extensionDebugging) args.push('--enable-unsafe-extension-debugging');
  // A headless launch otherwise advertises a "HeadlessChrome" User-Agent. When the copied profile is
  // signed in to Google, that headless fingerprint trips Google's session-theft protection and logs the
  // source profile out, while a windowed launch (normal Chrome UA) does not. Present the normal UA so a
  // headless clone matches a windowed one. Applied browser-wide so account reconcile requests use it too.
  if (userAgent) args.push(`--user-agent=${userAgent}`);
  if (profileName) args.push(`--profile-directory=${profileName}`);
  return args;
}

export function chromeMajorFromVersion(output) {
  const match = output.match(/(\d+)\.\d+\.\d+\.\d+/);
  return match ? Number.parseInt(match[1], 10) : null;
}

export function chromeUserAgentForMajor(major) {
  if (!Number.isInteger(major) || major < 1) return null;
  return `Mozilla/5.0 (${chromePlatformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function maxManagedBrowsers(options = {}) {
  const raw = process.env[MAX_BROWSERS_ENV] ?? browserToolsRuntimeConfig(options).maxBrowsers;
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_MAX_MANAGED_BROWSERS;
  return parsed;
}

export function assertChromeBinaryLaunchable(chromeBin, { env = process.env } = {}) {
  // Match Unix child-process lookup: an absent PATH uses the system default,
  // while an empty component denotes the working directory.
  const candidates = chromeBin.includes('/') ? [resolve(chromeBin)] :
    (env.PATH ?? '/usr/bin:/bin').split(delimiter).map((dir) => resolve(dir, chromeBin));
  let exists = false;
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate);
      exists = true;
      if (!stat.isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH candidate or report a single actionable error below.
    }
  }

  const problem = exists ? 'Chrome binary is not executable' : 'Chrome binary not found';
  throw new Error(`${problem}: ${chromeBin}. Set BROWSER_TOOLS_CHROME_BIN or browser.chromeBin in Browser Tools config.`);
}

function chromeAppBundleForExecutable(chromeBin) {
  const marker = '.app/Contents/MacOS/';
  const markerIndex = chromeBin.lastIndexOf(marker);
  if (markerIndex < 0) return null;
  return chromeBin.slice(0, markerIndex + '.app'.length);
}

export async function launchHeadlessChromeApp({ chromeBin, args, env = process.env, platform = process.platform }) {
  if (platform !== 'darwin') return null;
  const appBundle = chromeAppBundleForExecutable(chromeBin);
  if (!appBundle) return null;

  // The standard `open` command always makes a launched app eligible for Dock recents. Use the
  // native workspace option that opts out before Chrome registers, while retaining a new hidden
  // application instance for the isolated profile.
  const launcher = fileURLToPath(new URL('./mac-headless-launch.jxa', import.meta.url));
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)('osascript', ['-l', 'JavaScript', launcher, appBundle, ...args], {
      encoding: 'utf8', env,
    }));
  } catch (error) {
    const detail = error.stderr?.trim() || error.stdout?.trim() || error.message;
    throw new Error(`Chrome failed to launch through macOS NSWorkspace: ${detail}`, { cause: error });
  }

  const pidText = stdout.trim();
  const pid = /^\d+$/.test(pidText) ? Number(pidText) : NaN;
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error('Chrome launched through macOS NSWorkspace, but no process PID was returned');
  }
  return { pid };
}

export function browserClientPackagePath(packageJson = import.meta.url) {
  return createRequire(packageJson).resolve('puppeteer-core/package.json');
}

export function browserClientIdentity(packageJson = import.meta.url) {
  const { name, version } = JSON.parse(readFileSync(browserClientPackagePath(packageJson), 'utf8'));
  if (name !== 'rebrowser-puppeteer-core') throw new Error('Unexpected browser client package');
  return { name, version };
}

let client;
async function browserClient() {
  assertRebrowserConfig();
  client ??= import('puppeteer-core').then(({ default: puppeteer }) => puppeteer);
  return client;
}

export async function connectBrowser(sessionId = process.env.BROWSER_TOOLS_SESSION, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || /^\d+$/.test(sessionId) || Object.hasOwn(options, 'ownerToken')) {
    throw new TypeError('connectBrowser requires a supervised session ID, not a port or owner token');
  }
  return (await import('./session.mjs')).connectSession(sessionId, {
    browserId: process.env.BROWSER_TOOLS_BROWSER || undefined, ...options,
  });
}

/** Connects to a browser this process started itself, which needs no managed-browser ownership check. */
export async function connectOwnBrowser(browserWSEndpoint, options = {}) {
  return (await browserClient()).connect({ browserWSEndpoint, defaultViewport: null, ...options });
}

/** Connects to the one tab a tab broker leased (see tab-broker.mjs), seeing no other tab of the browser. */
export async function connectLeasedTab({ cdpUrl, tabUrl }, options = {}) {
  if (typeof cdpUrl !== 'string' || !cdpUrl.startsWith('ws://')) throw new Error('cdpUrl must be a ws:// address');
  if (typeof tabUrl !== 'string' || !tabUrl.startsWith('about:blank#')) throw new Error('tabUrl must be a leased tab address');
  const browser = await (await browserClient()).connect({
    browserWSEndpoint: cdpUrl,
    defaultViewport: null,
    ...options,
    targetFilter: (target) => target.url() === tabUrl,
  });
  const [page] = await browser.pages();
  if (!page) {
    await browser.disconnect();
    throw new Error('The leased tab is gone');
  }
  return { browser, page };
}

export async function withBrowser(sessionId, callback, options = {}) {
  const browser = await connectBrowser(sessionId, options);
  try {
    return await callback(browser);
  } finally {
    await browser.disconnect();
  }
}

export async function activePage(browser) {
  const pages = await browser.pages();
  const page = pages.at(-1);
  if (!page) throw new Error('No active tab found');
  return page;
}

export async function dedicatedPage(browser, urlMatcher, createUrl = null) {
  const pages = await browser.pages();
  let page = pages.find((candidate) => urlMatcher(candidate.url()));
  if (!page) {
    page = await browser.newPage({ background: true });
    if (createUrl) await page.goto(createUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
  }
  return page;
}

export function timestampedTmpPath(prefix, extension) {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9._-]/g, '-');
  const safeExtension = extension.replace(/^\./, '');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactDir = browserToolsArtifactDir();
  mkdirSync(artifactDir, { recursive: true });
  return join(artifactDir, `${safePrefix}-${timestamp}.${safeExtension}`);
}

export function fileExists(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
