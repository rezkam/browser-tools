import { randomUUID } from 'node:crypto';

// Transport-independent owner of the service, lazy browser, and individual lease lifecycles.
// Queued leases hold no slot. Allocating leases keep their slot until late resources are disposed.
// A lease may belong to a member, one of several clients sharing the browser: its tab_lease lines go
// to that member, and a free tab goes to the waiting member that holds the fewest (on a tie, the one
// served longest ago), so one client's burst cannot starve another.
export function createTabPool({ launchChrome, maxTabs, tabSeconds, proxyServer, log, idleMs }) {
  const waiting = [];
  const held = new Set();
  const allocations = new Set();
  const releases = new Set();
  let service = { phase: 'open' };
  let browser = { phase: 'idle' };
  let idleTimer;
  const lastGrant = new Map();
  let grants = 0;

  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (idleMs === undefined || held.size || waiting.length || service.phase !== 'open' || browser.phase !== 'running') return;
    const running = browser.value;
    idleTimer = setTimeout(() => {
      if (browser.phase !== 'running' || browser.value !== running || held.size || waiting.length) return;
      void stopBrowser(running).catch((error) => {
        log({ event: 'browser_idle_cleanup_failed', error: error.message });
        scheduleIdle();
      });
    }, idleMs).unref();
  }

  function track(set, task) {
    set.add(task);
    task.then(() => set.delete(task), () => set.delete(task));
    return task;
  }

  function stopBrowser(running) {
    const stopping = { phase: 'stopping', value: running };
    stopping.result = Promise.resolve().then(() => running.close()).then(() => {
      if (browser === stopping) browser = { phase: 'idle' };
    }, (error) => {
      // Retain a live owner for retry, but never resurrect a browser after its verified exit.
      if (browser === stopping) browser = { phase: 'running', value: running };
      throw error;
    });
    browser = stopping;
    return stopping.result;
  }

  async function ensureChrome() {
    if (service.phase !== 'open') throw new Error('The tab broker is closed');
    if (browser.phase === 'running') {
      const running = browser.value;
      if (running.browser.connected && running.child.exitCode === null && running.child.signalCode === null) return running;
      await stopBrowser(running);
      return ensureChrome();
    }
    if (browser.phase === 'stopping') {
      await browser.result;
      return ensureChrome();
    }
    if (browser.phase === 'idle') {
      const result = Promise.resolve().then(launchChrome).then((running) => {
        browser = { phase: 'running', value: running };
        running.exited.then(({ code, signal }) => {
          if (browser.value === running) browser = { phase: 'idle' };
          for (const lease of [...held]) {
            if (lease.chrome !== running) continue;
            lease.error = `Chrome exited (${signal ?? code})`;
            end(lease, 'error');
            // Verified exit settles failed cleanup, but allocations must still dispose late contexts.
            if (lease.cleanup.phase !== 'pending') release(lease);
          }
        });
        scheduleIdle();
        return running;
      }, (error) => {
        browser = { phase: 'idle' };
        throw error;
      });
      browser = { phase: 'starting', result };
    }
    return browser.result;
  }

  function pump() {
    if (service.phase !== 'open') return;
    for (const lease of held) {
      if (lease.cleanup.phase === 'failed') void dispose(lease);
    }
    while (held.size < maxTabs && waiting.length > 0) {
      const [lease] = waiting.splice(nextWaiting(), 1);
      lastGrant.set(lease.member, ++grants);
      lease.state = { phase: 'allocating' };
      held.add(lease);
      track(allocations, grant(lease));
    }
  }

  function nextWaiting() {
    const holding = new Map();
    for (const lease of held) holding.set(lease.member, (holding.get(lease.member) ?? 0) + 1);
    const rank = ({ member }) => [holding.get(member) ?? 0, lastGrant.get(member) ?? 0];
    let best = 0;
    for (let index = 1; index < waiting.length; index++) {
      const [held, served] = rank(waiting[index]);
      const [bestHeld, bestServed] = rank(waiting[best]);
      if (held < bestHeld || (held === bestHeld && served < bestServed)) best = index;
    }
    return best;
  }

  function write(lease, line) {
    if (!lease.response.writableEnded && !lease.response.destroyed) lease.response.write(`${JSON.stringify(line)}\n`);
  }

  function release(lease) {
    lease.cleanup = { phase: 'disposed' };
    if (held.delete(lease)) pump();
    scheduleIdle();
  }

  function dispose(lease) {
    if (lease.cleanup.phase === 'disposed') return Promise.resolve();
    if (lease.cleanup.phase === 'disposing') return lease.cleanup.result;
    const result = Promise.resolve().then(async () => {
      if (lease.cleanup.phase === 'disposed') return;
      if (lease.context) {
        try {
          await lease.chrome.session.send('Target.disposeBrowserContext', { browserContextId: lease.context });
        } catch {
          if (lease.cleanup.phase === 'disposed') return;
          // An unconfirmed disposal must not free capacity while its browser can still own the tab.
          if (browser.phase === 'running' && browser.value === lease.chrome) await stopBrowser(lease.chrome);
          else if (browser.phase === 'stopping' && browser.value === lease.chrome) await browser.result;
        }
      }
    }).then(() => release(lease), (error) => {
      if (lease.cleanup.phase !== 'disposed') lease.cleanup = { phase: 'failed', error };
      throw error;
    });
    lease.cleanup = { phase: 'disposing', result };
    return track(releases, result);
  }

  function end(lease, reason) {
    const previous = lease.state.phase;
    if (previous === 'ended') return;
    lease.state = { phase: 'ended', reason };
    clearTimeout(lease.timer);
    const queued = waiting.indexOf(lease);
    if (queued >= 0) waiting.splice(queued, 1);
    (lease.member?.log ?? log)({
      event: 'tab_lease',
      client: lease.client,
      waited_ms: (lease.granted ?? Date.now()) - lease.asked,
      held_ms: lease.granted ? Date.now() - lease.granted : 0,
      ended: reason,
      tabs: [...held].filter((candidate) => candidate.state.phase !== 'ended').length,
      waiting: waiting.length,
    });
    if (reason !== 'released') write(lease, reason === 'error' ? { error: lease.error } : { ended: reason });
    lease.response.end();
    if (previous === 'active') void dispose(lease);
    scheduleIdle();
    // An allocating lease is disposed by grant's finally, even if the context arrives after end.
  }

  async function grant(lease) {
    try {
      const running = await ensureChrome();
      if (lease.state.phase !== 'allocating') return;
      lease.chrome = running;
      const { browserContextId } = await running.session.send('Target.createBrowserContext', {
        disposeOnDetach: false,
        ...(proxyServer ? { proxyServer, proxyBypassList: '<-loopback>' } : {}),
      });
      lease.context = browserContextId;
      if (lease.state.phase !== 'allocating') return;
      await running.session.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId });
      if (lease.state.phase !== 'allocating') return;
      const tabUrl = `about:blank#${randomUUID()}`;
      const { targetId } = await running.session.send('Target.createTarget', { url: tabUrl, browserContextId });
      if (lease.state.phase !== 'allocating') return;
      lease.state = { phase: 'active' };
      lease.granted = Date.now();
      lease.timer = setTimeout(() => end(lease, 'expired'), tabSeconds * 1000);
      write(lease, { cdp_url: running.cdpUrl, target_id: targetId, tab_url: tabUrl, deadline: lease.granted + tabSeconds * 1000 });
    } catch (error) {
      lease.error = error instanceof Error ? error.message : String(error);
      end(lease, 'error');
    } finally {
      if (lease.state.phase === 'ended') await dispose(lease);
    }
  }

  function close() {
    if (service.phase === 'closing' || service.phase === 'closed') return service.result;
    // Publish closing before ending responses, whose close handlers can reenter the pool.
    const result = Promise.resolve().then(async () => {
      if (browser.phase === 'starting') await browser.result.catch(() => {});
      // Closing Chrome breaks stalled CDP work. Waiting for allocations first could deadlock.
      if (browser.phase === 'running') await stopBrowser(browser.value);
      else if (browser.phase === 'stopping') await browser.result;
      await Promise.allSettled([...allocations]);
      await Promise.allSettled([...releases]);
    }).then(() => { service = { phase: 'closed', result }; }, (error) => {
      service = { phase: 'close-failed', error };
      throw error;
    });
    service = { phase: 'closing', result };
    clearTimeout(idleTimer);
    for (const lease of [...held, ...waiting]) end(lease, 'closed');
    return result;
  }

  return {
    get running() { return browser.phase === 'running' ? browser.value : null; },
    get counts() { return { tabs: held.size, waiting: waiting.length }; },
    add(response, client, member) {
      if (service.phase !== 'open' || member?.closed) { response.writeHead(503).end(); return; }
      const lease = { state: { phase: 'queued' }, cleanup: { phase: 'pending' }, client, member, asked: Date.now(), response };
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      response.flushHeaders();
      response.on('close', () => end(lease, 'released'));
      waiting.push(lease);
      clearTimeout(idleTimer);
      pump();
    },
    // Ends the leases of a member that stopped sharing the browser; other members keep theirs.
    leave(member) {
      member.closed = true;
      for (const lease of [...held, ...waiting]) if (lease.member === member) end(lease, 'closed');
      pump();
    },
    // Stops a running browser that holds no tab and has none waiting, so its slot can go to another.
    async stopIfIdle() {
      if (browser.phase !== 'running' || held.size || waiting.length) return false;
      await stopBrowser(browser.value);
      return true;
    },
    close,
  };
}
