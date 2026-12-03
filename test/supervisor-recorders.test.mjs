import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { createSupervisorRecorders } from '../scripts/supervisor-recorders.mjs';

test('session stop aborts the recorder endpoint lookup before starting a worker', { timeout: 5000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'bt-recorder-lookup-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const supervisor = createSupervisor({ autoSweep: false });
  const entered = Promise.withResolvers();
  const fallback = new AbortController();
  t.after(() => { fallback.abort(); return supervisor.shutdown(); });
  const recording = createSupervisorRecorders({ supervisor, async endpoint(_id, { signal } = {}) {
    entered.resolve(signal ?? null);
    const stop = signal ?? fallback.signal;
    if (!stop.aborted) await once(stop, 'abort');
    stop.throwIfAborted();
  } });
  const id = supervisor.open();
  const args = { id, kind: 'cdp', cwd, args: ['--output', 'lookup-cancellation.jsonl'] };
  const starting = assert.rejects(recording('start', args), /fixture stop/);
  void starting.catch(() => {});
  const signal = await entered.promise;
  assert(signal, 'recorder startup must pass the session abort signal');
  assert(!signal.aborted);
  assert.deepEqual(recording.inventory().map(({ workerPid }) => workerPid), [null]);
  await supervisor.close(id, 'fixture stop');
  await starting;
  assert(signal.aborted);
  assert.deepEqual(supervisor.status(), []);
  assert.deepEqual(recording.inventory(), []);
  assert.deepEqual(readdirSync(cwd), []);
});
