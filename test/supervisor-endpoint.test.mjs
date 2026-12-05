import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createSupervisor } from '../scripts/supervisor.mjs';
import { createSupervisorEndpoints } from '../scripts/supervisor-endpoint.mjs';

for (const cause of ['client disconnect', 'session stop']) {
  test(`a pending external endpoint lookup is canceled on ${cause}`, { timeout: 5000 }, async () => {
    const supervisor = createSupervisor({ autoSweep: false });
    const entered = Promise.withResolvers();
    const canceled = Promise.withResolvers();
    const endpoints = createSupervisorEndpoints({ supervisor, async endpoint(_id, { signal } = {}) {
      entered.resolve();
      if (!signal) { canceled.resolve(false); throw new Error('Missing cancellation'); }
      if (!signal.aborted) await once(signal, 'abort');
      canceled.resolve(true);
      signal.throwIfAborted();
    } });
    let client;
    try {
      const id = supervisor.open();
      client = new WebSocket(await endpoints.issue(id));
      client.on('error', () => {});
      const closed = new Promise((resolve) => client.once('close', resolve));
      await entered.promise;
      assert.equal(supervisor.status()[0].busy, 1);
      if (cause === 'client disconnect') client.terminate();
      else await supervisor.close(id);
      assert.equal(await canceled.promise, true);
      await closed;
      assert.equal(supervisor.status().find((item) => item.id === id)?.busy ?? 0, 0);
    } finally {
      client?.terminate();
      await supervisor.shutdown();
      await endpoints.close();
    }
  });
}

test('external endpoints are private, hold active sessions and revoke access before browser close', { timeout: 5000 }, async () => {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  upstream.on('connection', (ws) => ws.on('message', (message, binary) => ws.send(message, { binary })));
  await once(upstream, 'listening');
  let time = 0;
  const supervisor = createSupervisor({ now: () => time, tickMs: 60_000 });
  const endpoints = createSupervisorEndpoints({ supervisor, endpoint: () => `ws://127.0.0.1:${upstream.address().port}/` });
  const clients = new Set();
  const connect = (url, options) => {
    const client = new WebSocket(url, options);
    clients.add(client);
    client.once('close', () => clients.delete(client));
    return client;
  };
  try {
    const id = supervisor.open({ idleMs: 100 });
    const address = await endpoints.issue(id);
    assert.match(address, /^ws:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/);
    assert.equal(await endpoints.issue(id), address);
    await assert.rejects(once(connect(new URL('/unknown', address)), 'open'), /404/);
    await assert.rejects(once(connect(address, { headers: { Host: 'wrong.example' } }), 'open'), /404/);
    const client = connect(address);
    await once(client, 'open');
    const received = once(client, 'message');
    client.send('{"id":1,"method":"Browser.getVersion"}');
    const [data, binary] = await received;
    assert.equal(binary, false);
    assert.equal(data.toString(), '{"id":1,"method":"Browser.getVersion"}');
    time = 200;
    await supervisor.sweep();
    assert.equal(supervisor.status()[0].busy, 1);
    await supervisor.allocate(id, 'browser', async () => ({ close: async () => {
      await assert.rejects(once(connect(address), 'open'), /404/);
    } }));
    const disconnected = once(client, 'close');
    await supervisor.close(id);
    await disconnected;
    assert.deepEqual(supervisor.status(), []);

    const unused = supervisor.open({ idleMs: 100 });
    const unusedAddress = await endpoints.issue(unused);
    time = 301;
    await supervisor.sweep();
    await assert.rejects(once(connect(unusedAddress), 'open'), /404/);
  } finally {
    for (const ws of clients) ws.terminate();
    await supervisor.shutdown();
    await endpoints.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});
