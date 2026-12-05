import { fork } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateOutputPath } from './cdp-common.mjs';
import { parseCdpEventCaptureOptions } from './cdp-event-capture.mjs';
import { parseHarCaptureOptions } from './har-capture.mjs';
import { assertFfmpegAvailable, normalizeGifOutputPath, parseGifOptions } from './gif-recorder.mjs';
import { hasFlag, requiredOptionValue } from './browser-control.mjs';
import { ANCHOR_EXIT_REASON } from './supervisor.mjs';

const worker = fileURLToPath(new URL('./supervisor-recording-worker.mjs', import.meta.url));
const formats = new Map([['har', ['har', parseHarCaptureOptions]], ['cdp', ['jsonl', parseCdpEventCaptureOptions]], ['gif', ['gif', parseGifOptions]]]);

export function createSupervisorRecorders({ supervisor, endpoint }) {
  const reports = new Map();
  const outputs = new Set();

  function startWorker(record, args, overwrite) {
    const staging = mkdtempSync(join(dirname(record.output), '.browser-tools-capture-'));
    const output = join(staging, basename(record.output));
    const ready = Promise.withResolvers();
    // The worker can fail before the caller awaits readiness.
    void ready.promise.catch(() => {});
    let child;
    try { child = fork(worker, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); }
    catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
    record.workerPid = child.pid;
    let outcome;
    let timer;
    const startupDeadline = setTimeout(() => {
      outcome = { error: 'Recorder did not become ready in 30 seconds' };
      child.kill('SIGKILL');
    }, 30_000).unref();
    const finished = new Promise((resolve) => {
      child.on('error', (error) => { outcome = { error: error.message }; });
      child.on('message', (message) => {
        if (message.phase) {
          record.phase = message.phase;
          if (message.phase === 'recording') {
            clearTimeout(startupDeadline);
            record.status = 'recording';
            ready.resolve();
          }
        } else outcome = message;
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        clearTimeout(startupDeadline);
        try {
          if (code !== 0 || !outcome?.result) throw new Error(outcome?.error ?? `Recorder exited (${signal ?? code})`);
          Object.assign(record, outcome.result, { phase: 'completed', status: 'completed' });
          ready.resolve();
        } catch (error) {
          let partialDirectory;
          try {
            if (readdirSync(staging).some((name) => {
              const stat = lstatSync(join(staging, name));
              return stat.isDirectory() || (stat.isFile() && stat.size > 0);
            })) partialDirectory = staging;
          } catch (inspection) {
            // Do not delete potentially recoverable data if inspection failed.
            if (inspection.code !== 'ENOENT') partialDirectory = staging;
          }
          const failure = partialDirectory ? new Error(`${error.message}; partial capture retained at ${partialDirectory}`, { cause: error }) : error;
          Object.assign(record, { phase: 'failed', status: 'failed', error: failure.message, partialDirectory });
          ready.reject(failure);
        } finally {
          if (!record.partialDirectory) {
            try { rmSync(staging, { recursive: true, force: true }); }
            catch (error) { console.error('Recorder staging cleanup failed:', error.message); }
          }
          outputs.delete(record.output);
          resolve();
        }
      });
    });
    child.send({ ...args, kind: record.kind, output, destination: record.output, staging, overwrite }, (error) => {
      if (!error) return;
      outcome = { error: error.message };
      child.kill('SIGKILL');
    });
    function close() {
      if (child.exitCode === null && child.signalCode === null && !timer) {
        timer = setTimeout(() => child.kill('SIGKILL'), 30_000).unref();
        if (child.connected) child.send('stop', () => {});
      }
      return finished;
    }
    return { close, ready: ready.promise, finished,
      expedite() { if (child.connected) child.send('anchor-exited', () => {}); },
    };
  }

  async function recording(action, { id, kind, args = [], cwd }) {
    const format = formats.get(kind);
    if (!format || typeof id !== 'string') throw new Error('Invalid recorder session or kind');
    for (const [key, report] of reports) {
      if (!report.active && !supervisor.status().some((session) => session.id === report.id)) reports.delete(key);
    }
    const key = `${id}:${kind}`;
    const previous = reports.get(key);
    const snapshot = (record) => ({ kind, recording: record?.active ?? false, ...record?.report });
    if (action === 'status') return snapshot(previous);
    if (action === 'stop') {
      if (!previous) throw new Error(`No ${kind} recording for this session`);
      if (previous.active && previous.resource) await supervisor.release(id, previous.resource);
      else if (previous.active) throw new Error('Recording is still starting');
      if (previous.report.error) throw new Error(previous.report.error);
      return snapshot(previous);
    }
    if (action !== 'start' || !Array.isArray(args) || args.some((arg) => typeof arg !== 'string') || typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new Error('Invalid recorder request');
    }
    if (previous?.active) throw new Error(`${kind} recording already active`);
    const [extension, parse] = format;
    const overwrite = hasFlag(args, '--overwrite');
    const raw = requiredOptionValue(args, '--output');
    const output = kind === 'gif' ? normalizeGifOutputPath(raw, { cwd }) : privateOutputPath(raw, extension, { cwd, overwrite });
    if (kind === 'gif') { assertFfmpegAvailable(); privateOutputPath(output, extension, { overwrite }); }
    const options = parse(args);
    if (outputs.has(output)) throw new Error('Capture output is already reserved');
    const record = { id, kind, output, phase: 'starting', status: 'starting' };
    const entry = { id, active: true, report: record };
    reports.set(key, entry);
    outputs.add(output);
    let workerStarted = false;
    try {
      const { id: resource, value } = await supervisor.allocate(id, 'recorder', async (signal) => {
        signal.throwIfAborted();
        const address = await endpoint(id, { signal });
        signal.throwIfAborted();
        const task = startWorker(record, { endpoint: address, options }, overwrite);
        workerStarted = true;
        const expedite = () => {
          if (signal.reason?.message === ANCHOR_EXIT_REASON) task.expedite();
        };
        signal.addEventListener('abort', expedite, { once: true });
        void task.finished.then(() => signal.removeEventListener('abort', expedite));
        return { value: task, close: task.close };
      });
      entry.resource = resource;
      void value.finished.then(async () => {
        entry.active = false;
        await supervisor.release(id, resource);
      }).catch(console.error);
      await value.ready;
      return snapshot(entry);
    } catch (error) {
      if (!workerStarted) outputs.delete(output);
      entry.active = false;
      record.phase = record.status = 'failed';
      record.error = error.message;
      throw error;
    }
  }

  recording.inventory = () => [...reports.values()].flatMap(({ active, report }) => {
    if (!active || ['completed', 'failed'].includes(report.phase)) return [];
    const { id: browserId, kind, phase, workerPid } = report;
    return [{ browserId, kind, phase, workerPid: workerPid ?? null }];
  });
  return recording;
}
