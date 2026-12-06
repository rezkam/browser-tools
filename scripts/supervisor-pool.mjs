import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { connectOwnBrowser } from './browser-control.mjs';
import { chromeSessionEnv } from './supervisor-ipc.mjs';
import { inspectProcess } from './supervisor-process.mjs';
import { DEFAULT_MAX_TABS, DEFAULT_TAB_SECONDS, LEAN_CHROME_ARGS, createSharedTabTransport } from './tab-broker.mjs';

// Variables that reach Chrome but do not change what it does, so clients that differ only in them can share.
const UNSHARED_ENV = new Set(['PATH', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR']);
const DISPLAY_ENV = new Set(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']);

/**
 * Clients whose Chrome would be launched identically share one pool: same binary, sandbox, headless
 * mode, proxy (flag and environment), display, locale and timezone, tab cap, tab time limit and port.
 * Anything else gets a Chrome of its own, so no client inherits another's proxy or sandbox.
 */
export function poolKey({ chromeBin = null, headless, noSandbox, proxyServer = null, maxTabs, tabSeconds, port, env }) {
  let binary = chromeBin;
  try { if (binary) binary = realpathSync(binary); } catch {}
  const launchEnv = Object.entries(chromeSessionEnv(env))
    .filter(([key]) => !UNSHARED_ENV.has(key) && !(headless && DISPLAY_ENV.has(key)))
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256')
    .update(JSON.stringify({ binary, headless, noSandbox, proxyServer, maxTabs, tabSeconds, port, launchEnv }))
    .digest('hex');
}

export function createSupervisorPool({ supervisor, chrome, sampleSeconds, log }) {
  const pools = new Map();

  function closePool(entry) {
    entry.closing ??= (async () => {
      if (pools.get(entry.key) === entry) pools.delete(entry.key);
      entry.lifetime.abort(new Error('The tab pool is closing'));
      await supervisor.close(entry.id);
    })();
    return entry.closing;
  }

  function closeIfUnused(entry) {
    return !entry.members.size && !entry.joining ? closePool(entry) : Promise.resolve();
  }

  function leave(entry, memberId) {
    const member = entry.members.get(memberId);
    if (!member) return Promise.resolve();
    entry.members.delete(memberId);
    member.signal.removeEventListener('abort', member.onAbort);
    member.leave();
    return closeIfUnused(entry);
  }

  function open(key, options) {
    const entry = { key, members: new Map(), joining: 0, closing: null, transport: null, lifetime: new AbortController(),
      headless: options.headless, proxied: options.proxyServer !== null };
    entry.id = supervisor.open({ idleMs: null });
    pools.set(key, entry);
    entry.ready = supervisor.allocate(entry.id, 'pool', async () => {
      const { headless, args, chromeBin, env, ...transportOptions } = options;
      const transport = await createSharedTabTransport({ ...transportOptions, sampleSeconds, log, idleMs: 15 * 60_000,
        launchManagedChrome: () => launch(entry, { headless, args, chromeBin, env }) });
      entry.transport = transport;
      return { value: transport, close: async () => {
        if (pools.get(key) === entry) pools.delete(key);
        await transport.close();
      } };
    }).then(({ value }) => value, async (error) => {
      await closePool(entry).catch(() => {});
      throw error;
    });
    entry.ready.catch(() => {});
    return entry;
  }

  async function launch(entry, { headless, args, chromeBin, env }) {
    const started = await chrome.start({ headless, pooled: true, extraArgs: args, idleMs: null, env, ...(chromeBin ? { chromeBin } : {}) }, entry.lifetime.signal);
    let browser;
    try {
      browser = await connectOwnBrowser(started.endpoint, { targetFilter: () => false, protocolTimeout: 5000 });
      const session = await browser.target().createCDPSession();
      const pages = observePages(session, (line) => entry.transport?.broadcast(line));
      await session.send('Target.setDiscoverTargets', { discover: true });
      const exit = Promise.withResolvers();
      const child = { pid: started.pid, exitCode: null, signalCode: null };
      const original = inspectProcess(started.pid);
      const check = () => {
        let process;
        try { process = inspectProcess(started.pid); } catch { return; }
        if (!process || (process.startIdentity && original?.startIdentity && process.startIdentity !== original.startIdentity)) {
          child.exitCode = 0;
          clearInterval(timer);
          exit.resolve({ code: 0 });
          void chrome.stop(started.id).catch(console.error);
        }
      };
      const timer = setInterval(check, 500).unref();
      return { child, browser, session, pages, cdpUrl: started.endpoint, cdpPort: started.port, exited: exit.promise,
        async close() {
          await chrome.stop(started.id);
          clearInterval(timer);
          child.exitCode = 0;
          exit.resolve({ code: 0 });
          await browser.disconnect();
        } };
    } catch (error) {
      await browser?.disconnect().catch(() => {});
      await chrome.stop(started.id);
      throw error;
    }
  }

  const ready = () => [...pools.values()].filter(({ transport, closing }) => transport && !closing);

  return {
    // Totals across shared browsers, in the shape status had when a daemon held one pool.
    status() {
      const all = ready();
      if (!all.length) return null;
      return {
        tabs: all.reduce((sum, { transport }) => sum + transport.counts.tabs, 0),
        waiting: all.reduce((sum, { transport }) => sum + transport.counts.waiting, 0),
        running: all.some(({ transport }) => transport.cdpPort !== null),
      };
    },
    // The debugging port of the first running shared browser, for callers that hold one pool.
    get cdpPort() { return ready().find(({ transport }) => transport.cdpPort !== null)?.transport.cdpPort ?? null; },
    // One line per shared browser.
    inventory() {
      return ready().map(({ transport, headless, proxied }) => ({
        ...transport.counts, running: transport.cdpPort !== null, pages: transport.running?.pages.size ?? 0, headless, proxied,
      }));
    },
    // Stops shared browsers that hold no tabs, so their slots can go to a launch that needs one.
    async stopIdleBrowsers() {
      const results = await Promise.allSettled(ready().map(({ transport }) => transport.stopIfIdle()));
      return results.some(({ status, value }) => status === 'fulfilled' && value);
    },
    async stop(id) {
      for (const entry of [...pools.values()]) if (entry.members.has(id)) await leave(entry, id);
      return { stopped: true };
    },
    async serve({ headless = false, maxTabs = DEFAULT_MAX_TABS, tabSeconds = DEFAULT_TAB_SECONDS, proxyServer, port = 0, noSandbox = false, chromeBin, env, log: clientLog }, signal) {
      if (!Number.isInteger(maxTabs) || maxTabs < 1 || maxTabs > DEFAULT_MAX_TABS) throw new RangeError(`maxTabs must be between 1 and ${DEFAULT_MAX_TABS}`);
      if (!Number.isInteger(tabSeconds) || tabSeconds < 1 || tabSeconds > 86400) throw new RangeError('Invalid tab duration');
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid broker port');
      if (typeof headless !== 'boolean') throw new TypeError('Invalid headless option');
      if (typeof noSandbox !== 'boolean') throw new TypeError('Invalid no-sandbox option');
      if (chromeBin !== undefined && (typeof chromeBin !== 'string' || !chromeBin.startsWith('/'))) throw new TypeError('Expected an absolute Chrome path');
      const args = LEAN_CHROME_ARGS.filter((arg) => !['--no-first-run', '--no-default-browser-check', '--disable-sync'].includes(arg));
      if (proxyServer !== undefined && proxyServer !== null) {
        const parsed = new URL(proxyServer);
        if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(parsed.protocol) || !parsed.hostname
          || parsed.username || parsed.password || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) {
          throw new Error('Expected a proxy server URL without credentials or a path');
        }
        proxyServer = `${parsed.protocol}//${parsed.host}`;
        args.push(`--proxy-server=${proxyServer}`, '--proxy-bypass-list=<-loopback>', '--webrtc-ip-handling-policy=disable_non_proxied_udp');
      } else proxyServer = null;
      // Containers and Linux hosts that restrict unprivileged user namespaces have no usable Chrome sandbox.
      if (noSandbox) args.push('--no-sandbox');
      signal.throwIfAborted();

      const key = poolKey({ chromeBin, headless, noSandbox, proxyServer, maxTabs, tabSeconds, port, env });
      for (;;) {
        let entry = pools.get(key);
        if (!entry || entry.closing) entry = open(key, { headless, args, chromeBin, env, proxyServer, maxTabs, tabSeconds, port });
        entry.joining++;
        let transport;
        try {
          transport = await entry.ready;
        } finally {
          entry.joining--;
        }
        // The last member left while this client waited: start a fresh pool rather than join a closing one.
        if (entry.closing) continue;
        if (signal.aborted) {
          await closeIfUnused(entry);
          signal.throwIfAborted();
        }
        const memberId = randomUUID();
        const sink = typeof clientLog === 'function' ? (line) => { log?.(line); clientLog(line); } : (log ?? (() => {}));
        const joined = transport.join({ basePath: `/${memberId}`, log: sink });
        const member = { leave: joined.leave, signal, onAbort: () => { void leave(entry, memberId).catch(console.error); } };
        entry.members.set(memberId, member);
        signal.addEventListener('abort', member.onAbort, { once: true });
        return { id: memberId, url: joined.url, members: entry.members.size };
      }
    },
  };
}

// Counts the browser's page targets without attaching to them, and reports a target whose renderer
// died. Chrome may report the crash for the page and for the tab that holds it, so each line names
// the target type; both carry the URL.
function observePages(session, report) {
  const targets = new Map();
  const pages = new Map();
  const remember = ({ targetId, type, url }) => {
    targets.set(targetId, { type, url });
    if (type === 'page') pages.set(targetId, url);
  };
  session.on('Target.targetCreated', ({ targetInfo }) => remember(targetInfo));
  session.on('Target.targetInfoChanged', ({ targetInfo }) => remember(targetInfo));
  session.on('Target.targetDestroyed', ({ targetId }) => { targets.delete(targetId); pages.delete(targetId); });
  session.on('Target.targetCrashed', ({ targetId, status, errorCode }) => {
    const target = targets.get(targetId);
    report({ event: 'renderer_crashed', type: target?.type ?? null, url: target?.url ?? null, status, error_code: errorCode, pages: pages.size });
  });
  return pages;
}
