import { chromeSessionEnv, supervisorRequest, supervisorSocketPath } from './supervisor-ipc.mjs';
import { ensureSupervisor, recoverOpenSupervisorRequest, recoverSupervisorRequest } from './supervisor-startup.mjs';
import { assertRebrowserConfig } from './rebrowser-config.mjs';

export async function startSession({ headless = false, anchorPid = process.pid, cliPid, idleMs, extensionDebugging = false, extensions = [], profileName, taskName,
  includeGoogle = false, forceProfileSync = false, sessionId } = {}) {
  assertRebrowserConfig();
  if (!Array.isArray(extensions)) throw new TypeError('Expected an array of local extension directories');
  const tools = extensions.length ? await import('./extensions.mjs') : null;
  const prepared = tools ? extensions.map(tools.extensionDirectory) : [];
  const path = supervisorSocketPath();
  await ensureSupervisor(path);
  const started = await supervisorRequest(path, 'browser.start', {
    headless, ...(anchorPid === null ? {} : { anchorPid }), cliPid, idleMs,
    profileName, taskName, includeGoogle, forceProfileSync, sessionId,
    extensionDebugging: prepared.length > 0 || extensionDebugging, env: chromeSessionEnv(),
  }, { timeoutMs: 65_000 });
  if (!prepared.length) return started;
  try {
    const browser = await connectToSession(started.id, { browserId: started.browserId }, true);
    try {
      const installed = [];
      for (const extension of prepared) installed.push(await tools.installTrustedExtension(browser, extension));
      return { ...started, extensions: installed };
    } finally { await browser.disconnect(); }
  } catch (error) {
    try { await stopSession(started.id, { browserId: started.browserId }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], `${error.message}; ${cleanup.message}`); }
    throw error;
  }
}

export function stopSession(id, { clean = false, browserId } = {}) {
  return recoverSupervisorRequest(supervisorSocketPath(), 'browser.stop', { id, clean, browserId }, { timeoutMs: 65_000 });
}

export function connectSession(id, options = {}) {
  return connectToSession(id, options, false);
}

export function connectCliSession() {
  const id = process.env.BROWSER_TOOLS_SESSION;
  if (!id) throw new Error('No supervised session selected. Use browser-tools with --session <id> or run under the session anchor.');
  return connectSession(id, { browserId: process.env.BROWSER_TOOLS_BROWSER || undefined });
}

export async function withCliSession(callback) {
  const browser = await connectCliSession();
  try { return await callback(browser); }
  finally { await browser.disconnect(); }
}

export async function loadSessionExtension(id, directory, { timeout = 30000, browserId } = {}) {
  const { extensionDirectory, installTrustedExtension } = await import('./extensions.mjs');
  const extension = extensionDirectory(directory);
  const browser = await connectToSession(id, { browserId }, true);
  try { return await installTrustedExtension(browser, extension, timeout); }
  finally { await browser.disconnect(); }
}

async function connectToSession(id, options, requireExtensionDebugging) {
  assertRebrowserConfig();
  const { connectOwnBrowser } = await import('./browser-control.mjs');
  const { browserId, ...browserOptions } = options;
  const { result: endpoint, socket } = await recoverOpenSupervisorRequest(supervisorSocketPath(), 'browser.attach', { id, browserId, requireExtensionDebugging });
  try {
    const { browserURL: _url, browserWSEndpoint: _endpoint, transport: _transport, ...connectionOptions } = browserOptions;
    const browser = await connectOwnBrowser(endpoint, connectionOptions);
    const disconnect = () => { void browser.disconnect(); };
    socket.once('close', disconnect);
    browser.once('disconnected', () => {
      socket.off('close', disconnect);
      socket.destroy();
    });
    if (socket.destroyed) {
      await browser.disconnect();
      throw new Error('Supervisor disconnected while attaching to Chrome');
    }
    return browser;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}