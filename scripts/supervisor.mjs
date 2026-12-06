import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const SUPERVISOR_TICK_MS = 1000;
export const ANCHOR_EXIT_REASON = 'Anchor exited';
const closeOrder = ['recorder', 'tab', 'pool', 'endpoint', 'browser'];

// A factory that rejects must dispose anything it acquired; a successful factory transfers ownership.
export function createSupervisor({ maxBrowsers = 4, maxTabs = 4, maxRecorders = 12, maxEndpoints = maxBrowsers,
  now = () => performance.now(), tickMs = SUPERVISOR_TICK_MS, anchorPollMs = tickMs, autoSweep = true,
  onSweepError = console.error } = {}) {
  const limits = { browser: maxBrowsers, tab: maxTabs, recorder: maxRecorders, pool: maxBrowsers, endpoint: maxEndpoints };
  for (const limit of Object.values(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Resource caps must be positive integers');
  }
  if (!Number.isInteger(tickMs) || tickMs < 1 || tickMs > 2147483647) throw new RangeError('Invalid sweep interval');
  if (!Number.isInteger(anchorPollMs) || anchorPollMs < 1 || anchorPollMs > tickMs) throw new RangeError('Invalid anchor poll interval');
  const sessions = new Map();
  const closingGroups = new Map();
  const groupMembers = (groupId) => [...sessions.values()].filter((item) => item.groupId === groupId);
  let shuttingDown = false;

  function open({ id = randomUUID(), groupId = id, idleMs = 15 * 60_000, anchorAlive, browserExited, prepareClose, maxUnanchoredMs = null, ageMs = 0 } = {}) {
    if (shuttingDown) throw new Error('Supervisor is shutting down');
    if (closingGroups.has(groupId)) throw new Error('Session is closing');
    if (idleMs !== null && (!Number.isFinite(idleMs) || idleMs < 0)) throw new RangeError('Invalid idle timeout');
    if (anchorAlive !== undefined && typeof anchorAlive !== 'function') throw new TypeError('Invalid anchor check');
    if (browserExited !== undefined && typeof browserExited !== 'function') throw new TypeError('Invalid browser exit check');
    if (prepareClose !== undefined && typeof prepareClose !== 'function') throw new TypeError('Invalid close preparation');
    if (sessions.has(id)) throw new Error('Session is already open');
    if ((maxUnanchoredMs !== null && (!Number.isFinite(maxUnanchoredMs) || maxUnanchoredMs <= 0)) || !Number.isFinite(ageMs) || ageMs < 0) {
      throw new RangeError('Invalid session lifetime');
    }
    const opened = now();
    sessions.set(id, { id, groupId, idleMs, anchorAlive, browserExited, prepareClose, maxUnanchoredMs, opened: opened - ageMs,
      lastActivity: opened, busy: 0, resources: new Set(), controller: new AbortController() });
    return id;
  }

  function begin(id) {
    const session = sessions.get(id);
    if (!session || session.controller.signal.aborted || closingGroups.has(session.groupId)) throw new Error('Session is not open');
    session.busy++;
    session.lastActivity = now();
    let released = false;
    return {
      signal: session.controller.signal,
      release() {
        if (released) return;
        released = true;
        session.busy--;
        session.lastActivity = now();
      },
    };
  }

  async function allocate(id, kind, factory, { recovering = false } = {}) {
    if (!Object.hasOwn(limits, kind) || (recovering && kind !== 'browser')) throw new TypeError('Invalid resource kind');
    const hold = begin(id);
    const session = sessions.get(id);
    try {
      let used = 0;
      for (const candidate of sessions.values()) {
        for (const resource of candidate.resources) if (resource.kind === kind) used++;
      }
      // Verified journaled browsers already exist. Inventory them even after a cap reduction.
      if (!recovering && used >= limits[kind]) throw new Error(`${kind} capacity reached`);
      const resource = { id: randomUUID(), kind };
      resource.ready = Promise.resolve().then(() => factory(hold.signal)).then(({ value, close }) => {
        resource.value = value;
        resource.close = close;
      }).catch((error) => {
        session.resources.delete(resource);
        throw error;
      });
      session.resources.add(resource);
      await resource.ready;
      hold.signal.throwIfAborted();
      return { id: resource.id, value: resource.value };
    } finally {
      hold.release();
    }
  }

  function dispose(session, resource) {
    resource.closing ??= resource.ready.then(async () => {
      await resource.close();
      session.resources.delete(resource);
    }, () => {}).finally(() => { resource.closing = undefined; });
    return resource.closing;
  }

  async function release(id, resourceId) {
    const session = sessions.get(id);
    const resource = session && [...session.resources].find(({ id }) => id === resourceId);
    if (!resource) return;
    await dispose(session, resource);
    session.lastActivity = now();
  }

  function prepareClosures(items) {
    const preparations = new Map();
    for (const { id, prepareClose } of items) {
      if (!prepareClose) continue;
      if (!preparations.has(prepareClose)) preparations.set(prepareClose, []);
      preparations.get(prepareClose).push(id);
    }
    for (const [prepare, ids] of preparations) prepare(ids);
  }

  function closeMembers(items, reason, id) {
    const pending = items.filter((item) => !item.closing);
    const prior = items.flatMap((item) => item.closing ? [item.closing] : []);
    if (!pending.length && !prior.length) return Promise.resolve();
    // Persist the group decision before abort listeners or recorder finalizers can run.
    try { prepareClosures(pending); }
    catch (error) { return Promise.reject(error); }
    const result = Promise.resolve().then(async () => {
      const errors = (await Promise.allSettled(prior)).flatMap((entry) => entry.status === 'rejected' ? [entry.reason] : []);
      for (const kind of closeOrder) {
        const results = await Promise.allSettled(pending.flatMap((item) => [...item.resources]
          .filter((resource) => resource.kind === kind).map((resource) => dispose(item, resource))));
        for (const entry of results) if (entry.status === 'rejected') errors.push(entry.reason);
      }
      for (const item of pending) if (!item.resources.size) sessions.delete(item.id);
      if (errors.length) throw new AggregateError(errors, `Session cleanup failed: ${id}`);
    }).finally(() => { for (const item of pending) item.closing = undefined; });
    for (const item of pending) item.closing = result;
    for (const item of pending) item.controller.abort(new Error(reason));
    return result;
  }

  function close(id, reason = 'stopped') {
    const item = sessions.get(id);
    return item?.closing ?? closingGroups.get(item?.groupId) ?? closeMembers(item ? [item] : [], reason, id);
  }

  function closeGroup(id, reason = 'stopped') {
    if (!closingGroups.has(id)) {
      const result = Promise.resolve().then(() => closeMembers(groupMembers(id), reason, id));
      closingGroups.set(id, result);
      void result.then(() => closingGroups.delete(id), () => closingGroups.delete(id));
    }
    return closingGroups.get(id);
  }

  async function sweep({ anchorsOnly = false } = {}) {
    if (shuttingDown) return; // Shutdown drives ordered teardown and can be retried explicitly.
    const cleanup = [];
    for (const groupId of new Set([...sessions.values()].map((item) => item.groupId))) {
      if (closingGroups.has(groupId)) continue;
      const members = groupMembers(groupId);
      const active = members.filter((item) => !item.controller.signal.aborted);
      if (!anchorsOnly) {
        for (const item of members) if (!item.closing && item.controller.signal.aborted) cleanup.push(close(item.id));
      }
      if (!active.length) continue;
      const time = now();
      let alive;
      try { alive = active[0].anchorAlive?.(); }
      catch (error) { cleanup.push(Promise.reject(error)); }
      let reason;
      if (alive === false) reason = ANCHOR_EXIT_REASON;
      else if (anchorsOnly) continue;
      else if (alive !== true && active.some(({ maxUnanchoredMs, opened }) => maxUnanchoredMs !== null && time - opened >= maxUnanchoredMs)) {
        reason = 'Unanchored session lifetime exceeded';
      } else if (!members.some(({ busy, resources }) => busy || [...resources].some(({ kind }) => kind !== 'browser' && kind !== 'endpoint')) &&
        active.every(({ idleMs }) => idleMs !== null) && time - Math.max(...members.map(({ lastActivity }) => lastActivity)) >=
        Math.max(...active.map(({ idleMs }) => idleMs))) reason = 'Session idle';
      if (reason) { cleanup.push(closeGroup(groupId, reason)); continue; }
      for (const item of active) {
        try { if (item.browserExited?.() === true) cleanup.push(close(item.id, 'Browser exited')); }
        catch (error) { cleanup.push(Promise.reject(error)); }
      }
    }
    const results = await Promise.allSettled(cleanup);
    const errors = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
    if (errors.length) throw new AggregateError(errors, 'Supervisor sweep failed');
  }

  let timer;
  function startSweeps() {
    if (timer || shuttingDown) return;
    const started = performance.now();
    let nextFull = started + tickMs;
    let nextAnchor = started + anchorPollMs;
    const advance = (deadline, period, time) => deadline + (1 + Math.floor((time - deadline) / period)) * period;
    function schedule() {
      const remaining = Math.min(nextFull, nextAnchor) - performance.now();
      timer = setTimeout(tick, Math.max(1, Math.ceil(remaining))).unref();
    }
    function tick() {
      if (shuttingDown) return;
      const time = performance.now();
      const full = time >= nextFull;
      const anchor = time >= nextAnchor;
      if (full) nextFull = advance(nextFull, tickMs, time);
      if (anchor) nextAnchor = advance(nextAnchor, anchorPollMs, time);
      // A full sweep includes anchor checks. Never wait for teardown before
      // scheduling the next tick: other sessions still need independent reaping.
      schedule();
      if (full || anchor) void sweep({ anchorsOnly: !full }).catch(onSweepError);
    }
    schedule();
  }
  if (autoSweep) startSweeps();
  return {
    open, begin, allocate, release, close, closeGroup, sweep, startSweeps, limits: Object.freeze(limits),
    status: () => [...sessions.values()].map(({ id, busy, lastActivity, controller, resources }) => ({
      id, busy, idleForMs: now() - lastActivity, closing: controller.signal.aborted,
      resources: [...resources].map(({ id, kind }) => ({ id, kind })),
    })),
    async shutdown() {
      shuttingDown = true;
      // Record all browser stops before waiting for a pool or any other group.
      // Recovery can then finish shutdown even if the daemon dies in a finalizer.
      prepareClosures(sessions.values());
      const groups = new Set([...sessions.values()].map(({ groupId }) => groupId));
      // Pool services own leases on Chrome tracked in a different group. Retire
      // their admission and lease responses before closing the remaining Chrome.
      const pools = [...groups].filter((id) => groupMembers(id).some((item) =>
        [...item.resources].some(({ kind }) => kind === 'pool')));
      const closeForShutdown = (id) => closeGroup(id, 'Supervisor shutdown');
      const results = await Promise.allSettled(pools.map(closeForShutdown));
      const poolErrors = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
      if (poolErrors.length) throw new AggregateError(poolErrors, 'Supervisor pool shutdown failed');
      results.push(...await Promise.allSettled([...groups].filter((id) => !pools.includes(id)).map(closeForShutdown)));
      const errors = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
      if (errors.length) throw new AggregateError(errors, 'Supervisor shutdown failed');
      clearTimeout(timer);
    },
  };
}
