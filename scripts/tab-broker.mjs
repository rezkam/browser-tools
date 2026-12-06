/**
 * One Chrome shared by clients that would launch it identically, handing out at most `maxTabs` tabs at
 * a time.
 *
 * A client leases a tab with an HTTP request that the broker answers with one JSON line once a tab is
 * free and then holds open. The tab lives in a browser context of its own, so tabs share no cookies or
 * storage, and the context is disposed when the client closes the connection (or exits), or when the
 * tab has been held for `tabSeconds`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createServer, get as httpGet } from 'node:http';
import { browserToolsChromeBin } from './browser-control.mjs';
import { chromeSessionEnv, openSupervisorRequest, supervisorRequest, supervisorSocketPath } from './supervisor-ipc.mjs';
import { ensureSupervisor } from './supervisor-startup.mjs';
import { createTabPool } from './tab-pool.mjs';

export const DEFAULT_MAX_TABS = 4;
export const DEFAULT_TAB_SECONDS = 120;
export const DEFAULT_SAMPLE_SECONDS = 15;

// Everything a fresh profile would start in the background is off: tabs are the only work.
export const LEAN_CHROME_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--no-startup-window',
  '--disable-sync',
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-background-networking',
  '--disable-domain-reliability',
  '--disable-client-side-phishing-detection',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--no-service-autorun',
  '--password-store=basic',
  '--mute-audio',
  '--disable-blink-features=AutomationControlled',
  // A closed tab's renderer would otherwise stay alive for the back-forward cache, and a spare
  // renderer is kept warm for the next navigation.
  '--disable-features=BackForwardCache,SpareRendererForSitePerProcess,Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AutofillServerCommunication',
];

function defaultLog(line) {
  process.stderr.write(`${JSON.stringify(line)}\n`);
}

export async function serveTabs({ headless = false, maxTabs, tabSeconds, proxyServer, port, noSandbox = false, onLog = defaultLog, ...unsupported } = {}) {
  if (Object.keys(unsupported).length) throw new Error('Unsupported supervised broker option; configure Chrome on the daemon instead');
  const path = supervisorSocketPath();
  await ensureSupervisor(path);
  const { socket, result } = await openSupervisorRequest(path, 'pool.serve', {
    // The daemon may have been started by another client, so the Chrome this caller resolved travels with it.
    headless, maxTabs, tabSeconds, proxyServer, port, noSandbox, chromeBin: browserToolsChromeBin(), env: chromeSessionEnv(),
  }, { onFrame: (frame) => { if (frame.log && typeof onLog === 'function') onLog(frame.log); } });
  const closed = new Promise((resolve) => socket.once('close', resolve));
  if (socket.destroyed) return { url: result.url, closed: Promise.resolve(), close: async () => {} };
  let stopping;
  return { url: result.url, closed, close() {
    stopping ??= (async () => {
      try {
        if (!socket.destroyed) await supervisorRequest(path, 'pool.stop', { id: result.id }, { timeoutMs: 65_000 });
      } finally { socket.destroy(); }
    })();
    return stopping;
  } };
}

/**
 * One Chrome behind one loopback HTTP server, shared by members: clients whose Chrome would be
 * launched identically. Each member leases at its own path and receives its own log lines; the proxy,
 * tab cap and tab time limit belong to the browser, so every member gets the same ones.
 */
export async function createSharedTabTransport({
  proxyServer = null,
  maxTabs = DEFAULT_MAX_TABS,
  tabSeconds = DEFAULT_TAB_SECONDS,
  sampleSeconds = DEFAULT_SAMPLE_SECONDS,
  host = '127.0.0.1',
  port = 0,
  log = defaultLog,
  launchManagedChrome,
  idleMs,
}) {
  if (typeof launchManagedChrome !== 'function') throw new TypeError('A supervisor-managed Chrome launcher is required');
  if (!Number.isInteger(maxTabs) || maxTabs < 1) throw new Error('maxTabs must be a positive integer');
  if (!(tabSeconds > 0)) throw new Error('tabSeconds must be positive');

  const members = new Map();
  const pool = createTabPool({ launchChrome: launchManagedChrome, maxTabs, tabSeconds, proxyServer, log, idleMs });
  const broadcast = (line) => {
    if (!members.size) log(line);
    for (const member of members.values()) member.log(line);
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://broker');
    const match = /^(.*)\/lease$/.exec(url.pathname);
    const member = request.method === 'GET' && match ? members.get(match[1]) : undefined;
    if (!member) {
      response.writeHead(404).end();
      return;
    }
    pool.add(response, url.searchParams.get('client') || 'unnamed', member);
  });
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const sampler =
    process.platform === 'linux'
      ? setInterval(() => {
          if (!pool.running) return;
          const sample = chromeMemory(pool.running.child.pid);
          if (sample) broadcast({ event: 'browser_memory', ...sample, ...pool.counts, members: members.size });
        }, sampleSeconds * 1000)
      : null;
  sampler?.unref();

  const origin = `http://${host}:${server.address().port}`;
  return {
    port: server.address().port,
    get counts() { return { ...pool.counts, members: members.size }; },
    get members() { return members.size; },
    get cdpPort() {
      return pool.running?.cdpPort ?? null;
    },
    get running() { return pool.running; },
    broadcast,
    join({ basePath = '', log: memberLog = log } = {}) {
      if (members.has(basePath)) throw new Error('A member already serves this path');
      const member = { log: memberLog, closed: false };
      members.set(basePath, member);
      return {
        url: `${origin}${basePath}`,
        leave() {
          if (members.get(basePath) !== member) return;
          members.delete(basePath);
          pool.leave(member);
        },
      };
    },
    stopIfIdle: () => pool.stopIfIdle(),
    async close() {
      if (sampler) clearInterval(sampler);
      const closing = pool.close();
      const transportClosed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await Promise.all([transportClosed, closing]);
    },
  };
}

/** A transport with a single member, for a broker that serves only its own client. */
export async function serveTabTransport({ basePath = '', log = defaultLog, ...options }) {
  const transport = await createSharedTabTransport({ ...options, log });
  const member = transport.join({ basePath, log });
  return {
    url: member.url,
    get counts() { const { tabs, waiting } = transport.counts; return { tabs, waiting }; },
    get cdpPort() { return transport.cdpPort; },
    close: () => transport.close(),
  };
}

const PROCESS_TYPES = { renderer: 'renderer', 'gpu-process': 'gpu', utility: 'utility', zygote: 'zygote' };

/** Proportional set size of Chrome's process tree, by process type, from /proc. */
export function chromeMemory(rootPid) {
  const children = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(name));
    } catch {
      // The process exited while the table was read.
    }
  }
  const pss = { browser: 0, renderer: 0, gpu: 0, utility: 0, zygote: 0, other: 0 };
  let processes = 0;
  let renderers = 0;
  const pending = [rootPid];
  while (pending.length > 0) {
    const pid = pending.pop();
    pending.push(...(children.get(pid) ?? []));
    try {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      const kib = Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0);
      const type = /--type=([\w-]+)/.exec(readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '))?.[1];
      const key = pid === rootPid ? 'browser' : (PROCESS_TYPES[type] ?? 'other');
      pss[key] += kib;
      processes += 1;
      if (key === 'renderer') renderers += 1;
    } catch {
      // The process exited while it was read.
    }
  }
  if (processes === 0) return null;
  const mib = (kib) => Math.round(kib / 1024);
  return {
    total_mib: mib(Object.values(pss).reduce((sum, kib) => sum + kib, 0)),
    pss_mib: Object.fromEntries(Object.entries(pss).map(([key, kib]) => [key, mib(kib)])),
    processes,
    renderers,
  };
}

/**
 * Waits for a tab from the broker at `brokerUrl`. The tab is the client's until `release()` is called
 * or the process exits; `ended` settles with 'expired' if the broker took the tab back first.
 * The tab is the page at `tabUrl` in the browser at `cdpUrl`.
 */
export function leaseTab(brokerUrl, { client = 'unnamed' } = {}) {
  return new Promise((resolve, reject) => {
    let state = { phase: 'waiting' };
    let resolveEnded;
    const ended = new Promise((resolve) => { resolveEnded = resolve; });
    const finish = (reason, error = null) => {
      if (state.phase === 'ended') return;
      if (state.phase === 'waiting') reject(error ?? new Error(`the tab broker ${reason} the lease before granting a tab`));
      state = { phase: 'ended', reason };
      resolveEnded(reason);
    };
    const request = httpGet(`${brokerUrl}/lease?client=${encodeURIComponent(client)}`, { agent: false }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        finish('error', new Error(`the tab broker refused the lease with HTTP ${response.statusCode}`));
        request.destroy();
        return;
      }
      response.setEncoding('utf8');
      let buffer = '';
      response.on('data', (chunk) => {
        buffer += chunk;
        for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
          if (state.phase === 'ended') return;
          try {
            const line = JSON.parse(buffer.slice(0, index));
            buffer = buffer.slice(index + 1);
            if (line.error) {
              finish('error', new Error(`the tab broker could not open a tab: ${line.error}`));
              request.destroy();
            } else if (line.ended) {
              finish(line.ended);
              request.destroy();
            } else if (state.phase === 'waiting') {
              if (!line.cdp_url || !line.target_id || !line.tab_url || !Number.isFinite(line.deadline)) {
                throw new Error('the tab broker sent an invalid lease grant');
              }
              state = { phase: 'active' };
              resolve({
                cdpUrl: line.cdp_url,
                targetId: line.target_id,
                tabUrl: line.tab_url,
                deadline: line.deadline,
                ended,
                release: () => { finish('released'); request.destroy(); },
              });
            }
          } catch (error) {
            finish('error', error);
            request.destroy();
          }
        }
      });
      response.on('error', (error) => finish('released', error));
      response.on('close', () => finish('released', new Error('the tab broker closed the lease before granting a tab')));
    });
    request.on('error', (error) => finish('released', error));
  });
}
