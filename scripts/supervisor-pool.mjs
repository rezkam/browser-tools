import { randomUUID } from 'node:crypto';
import { connectOwnBrowser } from './browser-control.mjs';
import { inspectProcess } from './supervisor-process.mjs';
import { DEFAULT_MAX_TABS, DEFAULT_TAB_SECONDS, LEAN_CHROME_ARGS, serveTabTransport } from './tab-broker.mjs';

export function createSupervisorPool({ supervisor, chrome, sampleSeconds, log }) {
  let current;
  return {
    status: () => current ? { ...current.broker.counts, running: current.broker.cdpPort !== null } : null,
    get cdpPort() { return current?.broker.cdpPort ?? null; },
    async stop(id) {
      if (current?.id === id) await supervisor.close(id);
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
      }
      // Containers and Linux hosts that restrict unprivileged user namespaces have no usable Chrome sandbox.
      if (noSandbox) args.push('--no-sandbox');
      signal.throwIfAborted();
      const id = supervisor.open({ idleMs: null });
      const stop = () => { void supervisor.close(id).catch(console.error); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        const { value: broker } = await supervisor.allocate(id, 'pool', async () => {
          const sink = typeof clientLog === 'function' ? (line) => { log?.(line); clientLog(line); } : log;
          const broker = await serveTabTransport({ maxTabs, tabSeconds, proxyServer, port, sampleSeconds, log: sink,
            idleMs: 15 * 60_000, basePath: `/${randomUUID()}`, launchManagedChrome: launch });
          current = { id, broker };
          return { value: broker, close: async () => {
            await broker.close();
            if (current?.id === id) current = null;
            signal.removeEventListener('abort', stop);
          } };
        });
        return { id, url: broker.url };
      } catch (error) {
        signal.removeEventListener('abort', stop);
        await supervisor.close(id);
        throw error;
      }

      async function launch() {
        const started = await chrome.start({ headless, pooled: true, extraArgs: args, idleMs: null, env, ...(chromeBin ? { chromeBin } : {}) }, signal);
        let browser;
        try {
          browser = await connectOwnBrowser(started.endpoint, { targetFilter: () => false, protocolTimeout: 5000 });
          const session = await browser.target().createCDPSession();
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
          return { child, browser, session, cdpUrl: started.endpoint, cdpPort: started.port, exited: exit.promise,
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
    },
  };
}
