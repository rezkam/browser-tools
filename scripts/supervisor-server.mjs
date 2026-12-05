import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import { encodeFrame, protocolVersion, readFrame } from './supervisor-ipc.mjs';

// A client that stops reading loses log lines rather than growing the daemon's memory.
const maxLogBacklog = 1024 * 1024;

export async function listenSupervisor({ path, supervisor, dispatch, emptyMs = 5 * 60_000, now = () => performance.now(),
  shutdown = () => supervisor.shutdown(), extraStatus = () => ({}), sessionInventory = (items) => items,
  selectBrowser = (id) => id, onError = console.error }) {
  const sockets = new Set();
  let ending;
  const stopReplies = new Set();
  let timer;
  let emptySince = supervisor.status().length ? null : now();
  const server = createServer(handle);
  server.maxConnections = 128;
  server.listen(path);
  await once(server, 'listening');
  try { chmodSync(path, 0o600); } catch (error) { server.close(); throw error; }
  server.on('error', onError);

  function stop(reply) {
    if (reply) stopReplies.add(reply);
    ending ??= Promise.resolve().then(shutdown).then(() => {
      for (const send of stopReplies) send();
      clearInterval(timer);
      server.close();
      for (const socket of sockets) socket.destroySoon();
    }).catch((error) => {
      ending = undefined;
      throw error;
    }).finally(() => stopReplies.clear());
    return ending;
  }

  async function handle(socket) {
    sockets.add(socket);
    const controller = new AbortController();
    socket.on('error', () => {});
    socket.once('close', () => {
      controller.abort();
      sockets.delete(socket);
      if (!sockets.size && supervisor.status().length) emptySince = null;
    });
    let id = null;
    let held = false;
    try {
      socket.setTimeout(3000);
      const request = await readFrame(socket);
      socket.setTimeout(0);
      id = typeof request?.id === 'string' && request.id.length <= 64 ? request.id : null;
      if (request?.version !== protocolVersion) throw new Error('Unsupported supervisor protocol version');
      if (!id || typeof request.cmd !== 'string' || !request.args || typeof request.args !== 'object' || Array.isArray(request.args)) {
        throw new Error('Invalid supervisor request');
      }
      if (ending && request.cmd !== 'daemon.stop') throw new Error('Supervisor is shutting down');
      let result;
      switch (request.cmd) {
        case 'daemon.status':
          result = request.args.readyOnly === true ? { pid: process.pid, version: protocolVersion } :
            { pid: process.pid, version: protocolVersion, sessions: sessionInventory(supervisor.status()), ...extraStatus() };
          break;
        case 'daemon.statusStream': {
          socket.setTimeout(10_000, () => socket.destroy());
          const sessions = sessionInventory(supervisor.status());
          for (const session of sessions) {
            if (controller.signal.aborted) return;
            const frame = encodeFrame({ id, ok: true, more: true, result: session });
            // Wait for each write before serializing the next item so a slow
            // reader cannot accumulate an unbounded queue of output frames.
            await new Promise((resolve, reject) => socket.write(frame, (error) => error ? reject(error) : resolve()));
          }
          result = { count: sessions.length };
          break;
        }
        case 'daemon.stop':
          await stop(() => {
            if (!socket.destroyed) socket.end(encodeFrame({ id, ok: true, result: { stopped: true } }));
          });
          return;
        case 'pool.serve': {
          if (!dispatch) throw new Error('Pool service unavailable');
          // The daemon has no terminal, so the pool's log lines go to the client holding the pool.
          const early = [];
          let streaming = false;
          const log = (line) => {
            if (socket.destroyed || socket.writableLength > maxLogBacklog) return;
            let frame;
            try { frame = encodeFrame({ id, ok: true, more: true, log: line }); } catch { return; }
            if (streaming) socket.write(frame);
            else early.push(frame);
          };
          result = await dispatch(request.cmd, { ...request.args, log }, controller.signal);
          socket.on('data', () => socket.destroy());
          socket.write(encodeFrame({ id, ok: true, result }));
          for (const frame of early.splice(0)) socket.write(frame);
          streaming = true;
          held = true;
          return;
        }
        case 'browser.attach': {
          if (!dispatch) throw new Error(`Unknown supervisor command: ${request.cmd}`);
          const browserId = selectBrowser(request.args.id, request.args.browserId);
          const hold = supervisor.begin(browserId);
          socket.once('close', hold.release);
          const endLease = () => socket.destroy();
          hold.signal.addEventListener('abort', endLease, { once: true });
          socket.once('close', () => hold.signal.removeEventListener('abort', endLease));
          result = await dispatch('browser.endpoint', { ...request.args, id: browserId }, controller.signal);
          // Only the initial request is valid on a held connection.
          socket.on('data', endLease);
          socket.write(encodeFrame({ id, ok: true, result }));
          held = true;
          return;
        }
        default:
          if (!dispatch) throw new Error(`Unknown supervisor command: ${request.cmd}`);
          result = await dispatch(request.cmd, request.args, controller.signal);
      }
      socket.end(encodeFrame({ id, ok: true, result }));
    } catch (error) {
      if (!socket.writableEnded && !socket.destroyed) {
        socket.end(encodeFrame({ id, ok: false, error: String(error?.message ?? error).slice(0, 1000) }));
      }
    } finally {
      if (!held) socket.destroySoon();
    }
  }

  timer = setInterval(() => {
    if (supervisor.status().length) {
      emptySince = null;
      return;
    }
    const time = now();
    emptySince ??= time;
    if (!sockets.size && time - emptySince >= emptyMs) void stop().catch(onError);
  }, Math.max(1, Math.min(1000, emptyMs))).unref();

  return { stop, closed: once(server, 'close') };
}
