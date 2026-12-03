import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createSupervisor } from '../scripts/supervisor.mjs';

function fixture(t, options = {}) {
  let time = 0;
  const supervisor = createSupervisor({ now: () => time, tickMs: 60_000, ...options });
  t.after(() => supervisor.shutdown());
  return { supervisor, advance: (ms) => { time += ms; } };
}

const resource = (close = () => {}) => () => ({ value: 'ready', close });

test('an automatic group close persists all members before finalizing any recorder', async (t) => {
  const { supervisor, advance } = fixture(t);
  const events = [];
  let fail = true;
  const prepareClose = (ids) => {
    events.push(ids);
    if (fail) throw new Error('injected journal failure');
  };
  for (const id of ['one', 'two']) {
    supervisor.open({ id, groupId: 'group', maxUnanchoredMs: 50, prepareClose });
    await supervisor.allocate(id, 'recorder', resource(() => { events.push(id); }));
  }
  advance(50);
  await assert.rejects(supervisor.sweep(), (error) => error.errors[0].message === 'injected journal failure');
  assert.deepEqual(events, [['one', 'two']]);
  assert(supervisor.status().every(({ closing }) => !closing));
  fail = false;
  await supervisor.sweep();
  assert.deepEqual(events, [['one', 'two'], ['one', 'two'], 'one', 'two']);
  assert.deepEqual(supervisor.status(), []);
});

test('idle cleanup waits for work, then measures idle from the end of the command', async (t) => {
  const { supervisor, advance } = fixture(t);
  const session = supervisor.open({ idleMs: 50 });
  let closed = false;
  await supervisor.allocate(session, 'browser', resource(() => { closed = true; }));
  const command = supervisor.begin(session);
  advance(60);
  await supervisor.sweep();
  assert.equal(closed, false);
  command.release();
  advance(49);
  command.release();
  await supervisor.sweep();
  assert.equal(closed, false);
  advance(1);
  await supervisor.sweep();
  assert.equal(closed, true);
  assert.deepEqual(supervisor.status(), []);
});

test('session-wide idle follows the last sibling activity and respects a headed sibling', async (t) => {
  const { supervisor, advance } = fixture(t);
  const first = supervisor.open({ groupId: 'group', idleMs: 50 });
  const second = supervisor.open({ groupId: 'group', idleMs: 50 });
  const hold = supervisor.begin(second);
  advance(100);
  await supervisor.sweep();
  assert.equal(supervisor.status().length, 2);
  hold.release();
  advance(49);
  await supervisor.sweep();
  assert.equal(supervisor.status().length, 2);
  const headed = supervisor.open({ groupId: 'group', idleMs: null });
  advance(100);
  await supervisor.sweep();
  assert.equal(supervisor.status().length, 3);
  await supervisor.close(headed);
  await supervisor.sweep();
  assert.deepEqual(supervisor.status().filter(({ id }) => [first, second].includes(id)), []);
});

test('group teardown seals admissions and finalizes every recorder before any browser closes', async (t) => {
  const { supervisor } = fixture(t);
  const first = supervisor.open({ groupId: 'group' });
  const second = supervisor.open({ groupId: 'group' });
  const events = [];
  const deferred = Promise.withResolvers();
  const entered = Promise.withResolvers();
  await supervisor.allocate(first, 'recorder', resource(async () => {
    entered.resolve();
    await deferred.promise;
    events.push('recorder1');
  }));
  await supervisor.allocate(second, 'recorder', resource(() => events.push('recorder2')));
  await supervisor.allocate(first, 'browser', resource(() => events.push('browser1')));
  await supervisor.allocate(second, 'browser', resource(() => events.push('browser2')));
  const closing = supervisor.closeGroup('group');
  assert.throws(() => supervisor.open({ groupId: 'group' }), /closing/);
  assert.throws(() => supervisor.begin(first), /not open/);
  const concurrent = supervisor.close(second);
  await entered.promise;
  assert.deepEqual(events, ['recorder2']);
  deferred.resolve();
  await Promise.all([closing, concurrent]);
  assert.deepEqual(events, ['recorder2', 'recorder1', 'browser1', 'browser2']);
  assert.deepEqual(supervisor.status(), []);
});

test('daemon shutdown retires pool leases before closing pooled Chrome', async (t) => {
  const { supervisor } = fixture(t);
  const chrome = supervisor.open();
  const pool = supervisor.open({ idleMs: null });
  const entered = Promise.withResolvers();
  const drained = Promise.withResolvers();
  const order = [];
  await supervisor.allocate(chrome, 'browser', resource(() => order.push('chrome')));
  await supervisor.allocate(pool, 'pool', resource(async () => {
    entered.resolve();
    await drained.promise;
    order.push('leases');
  }));
  const stop = supervisor.shutdown();
  try {
    await entered.promise;
    await supervisor.sweep();
    assert.deepEqual(order, []);
  } finally { drained.resolve(); await stop; }
  assert.deepEqual(order, ['leases', 'chrome']);
});

test('after 30 minutes a live anchored headed session stays open but a default headless session expires', async (t) => {
  const { supervisor, advance } = fixture(t);
  const anchorAlive = () => true;
  const headed = supervisor.open({ idleMs: null, anchorAlive });
  const headless = supervisor.open({ anchorAlive });
  await supervisor.allocate(headed, 'browser', resource());
  await supervisor.allocate(headless, 'browser', resource());
  advance(30 * 60_000);
  await supervisor.sweep();
  assert.deepEqual(supervisor.status().map(({ id }) => id), [headed]);
});

test('unanchored lifetime uses recovered age, ignores activity, and skips verified live anchors', async (t) => {
  const { supervisor, advance } = fixture(t);
  const maxUnanchoredMs = 7_200_000;
  const options = { maxUnanchoredMs, ageMs: maxUnanchoredMs - 50, idleMs: null };
  const unanchored = supervisor.open(options);
  const opaque = supervisor.open({ ...options, anchorAlive: () => undefined });
  const anchored = supervisor.open({ ...options, anchorAlive: () => true });
  const unanchoredWork = supervisor.begin(unanchored);
  const opaqueWork = supervisor.begin(opaque);
  await supervisor.allocate(unanchored, 'recorder', resource());
  advance(49);
  await supervisor.sweep();
  assert.equal(supervisor.status().length, 3);
  advance(1);
  await supervisor.sweep();
  assert.equal(unanchoredWork.signal.reason.message, 'Unanchored session lifetime exceeded');
  assert.equal(opaqueWork.signal.reason.message, 'Unanchored session lifetime exceeded');
  assert.deepEqual(supervisor.status().map(({ id }) => id), [anchored]);
});

test('recorder and pooled tab keep a session active, and cleanup closes in order', async (t) => {
  const { supervisor, advance } = fixture(t);
  const session = supervisor.open({ idleMs: 50 });
  const order = [];
  for (const kind of ['browser', 'tab', 'recorder']) {
    await supervisor.allocate(session, kind, resource(() => { order.push(kind); }));
  }
  advance(60);
  await supervisor.sweep();
  assert.deepEqual(order, []);
  await supervisor.close(session);
  assert.deepEqual(order, ['recorder', 'tab', 'browser']);
});

test('the autonomous timer cleans up when a real owner process exits', async (t) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)']);
  t.after(() => child.kill());
  // A full sweep cannot run before this test's deadline. The early anchor
  // check must close the dead anchor without evaluating other policies.
  const { supervisor } = fixture(t, { tickMs: 60_000, anchorPollMs: 10, autoSweep: false });
  const held = supervisor.open({ idleMs: null, anchorAlive: () => child.signalCode === null && child.exitCode === null });
  const other = supervisor.open({ idleMs: 0, browserExited: () => { throw new Error('not an anchor check'); } });
  const opaque = supervisor.open({ idleMs: null, anchorAlive: () => undefined, maxUnanchoredMs: 1, ageMs: 2 });
  const cleaned = Promise.withResolvers();
  await supervisor.allocate(held, 'browser', resource(cleaned.resolve));
  const exit = once(child, 'exit');
  child.kill();
  await exit;
  await delay(50);
  assert.equal(supervisor.status().find(({ id }) => id === held)?.closing, false, 'recovery must finish before automatic cleanup');
  supervisor.startSweeps();
  await Promise.race([cleaned.promise, delay(2000, undefined, { ref: false }).then(() => assert.fail('Timer did not clean up'))]);
  await supervisor.close(held);
  assert.deepEqual(supervisor.status().map(({ id }) => id), [other, opaque]);
});

test('scheduled full sweeps continue while an earlier anchor teardown is stalled', { timeout: 5000 }, async (t) => {
  const { supervisor } = fixture(t, { tickMs: 200, anchorPollMs: 25, autoSweep: false });
  const anchorClosing = Promise.withResolvers();
  const finishAnchor = Promise.withResolvers();
  const browserChecked = Promise.withResolvers();
  const anchor = supervisor.open({ anchorAlive: () => false });
  const other = supervisor.open({ idleMs: null, browserExited: () => { browserChecked.resolve(); return false; } });
  await supervisor.allocate(anchor, 'browser', resource(async () => {
    anchorClosing.resolve();
    await finishAnchor.promise;
  }));
  try {
    supervisor.startSweeps();
    await anchorClosing.promise;
    await browserChecked.promise;
    assert.deepEqual(supervisor.status().map(({ id, closing }) => [id, closing]), [[anchor, true], [other, false]]);
  } finally { finishAnchor.resolve(); }
});

test('verified browser exit releases capacity even during activity; unverifiable identity does not', async (t) => {
  const { supervisor } = fixture(t, { maxBrowsers: 1 });
  let phase = 'unverified';
  const id = supervisor.open({ idleMs: null, anchorAlive: () => true, browserExited: () => {
    if (phase === 'unverified') throw new Error('Cannot verify browser');
    return phase === 'exited';
  } });
  let closed = false;
  await supervisor.allocate(id, 'browser', resource(() => { closed = true; }));
  const hold = supervisor.begin(id);
  await assert.rejects(supervisor.sweep(), (error) => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(({ message }) => message), ['Cannot verify browser']);
    return true;
  });
  assert.equal(closed, false);
  const other = supervisor.open();
  await assert.rejects(supervisor.allocate(other, 'browser', resource()), /capacity reached/);
  phase = 'exited';
  await supervisor.sweep();
  assert.equal(hold.signal.reason.message, 'Browser exited');
  assert.equal(closed, true);
  hold.release();
  assert.deepEqual(supervisor.status().map((session) => session.id), [other]);
  await supervisor.allocate(other, 'browser', resource());
});

test('pool and dedicated browsers reserve a shared slot, including pending and closing launches', async (t) => {
  const { supervisor } = fixture(t, { maxBrowsers: 1 });
  const pool = supervisor.open();
  const dedicated = supervisor.open();
  const gate = Promise.withResolvers();
  let closes = 0;
  const starting = supervisor.allocate(pool, 'browser', () => gate.promise);
  await assert.rejects(supervisor.allocate(dedicated, 'browser', resource()), /capacity/);
  const stopping = supervisor.close(pool);
  await assert.rejects(supervisor.allocate(dedicated, 'browser', resource()), /capacity/);
  gate.resolve({ value: 'late', close: () => { closes++; } });
  await assert.rejects(starting, /stopped/);
  await stopping;
  assert.equal(closes, 1);
  assert.equal((await supervisor.allocate(dedicated, 'browser', resource())).value, 'ready');
});

test('a reduced cap admits verified recovered inventory but refuses additional browser starts', async (t) => {
  const { supervisor } = fixture(t, { maxBrowsers: 1 });
  const ids = [supervisor.open(), supervisor.open()];
  for (const id of ids) await supervisor.allocate(id, 'browser', resource(), { recovering: true });
  const fresh = supervisor.open();
  await assert.rejects(supervisor.allocate(fresh, 'browser', resource()), /browser capacity reached/);
  await supervisor.close(ids[0]);
  await assert.rejects(supervisor.allocate(fresh, 'browser', resource()), /browser capacity reached/);
  await supervisor.close(ids[1]);
  await supervisor.allocate(fresh, 'browser', resource());
});

test('a failed close holds capacity and can be retried by the next sweep', async (t) => {
  const { supervisor } = fixture(t, { maxBrowsers: 1 });
  const session = supervisor.open();
  const other = supervisor.open();
  let attempts = 0;
  await supervisor.allocate(session, 'browser', resource(() => {
    if (++attempts === 1) throw new Error('exit not confirmed');
  }));
  await assert.rejects(supervisor.close(session), (error) => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors.map(({ message }) => message), ['exit not confirmed']);
    return true;
  });
  await assert.rejects(supervisor.allocate(other, 'browser', resource()), /capacity/);
  await supervisor.sweep();
  assert.equal(attempts, 2);
  await supervisor.allocate(other, 'browser', resource());
});

test('a stalled teardown does not stop the next sweep from reaping other sessions', async (t) => {
  const { supervisor, advance } = fixture(t);
  const first = supervisor.open({ idleMs: 10 });
  const second = supervisor.open({ idleMs: 20 });
  const gate = Promise.withResolvers();
  await supervisor.allocate(first, 'browser', resource(() => gate.promise));
  try {
    advance(10);
    const stalled = supervisor.sweep();
    advance(10);
    await supervisor.sweep();
    assert.deepEqual(supervisor.status().map(({ id }) => id), [first]);
    gate.resolve();
    await stalled;
  } finally {
    gate.resolve();
  }
});
