import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

export function createSupervisorEndpoints({ supervisor, endpoint }) {
  const paths = new Map();
  const sessions = new Map();
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  let listening;

  server.on('upgrade', async (request, socket, head) => {
    const entry = paths.get(request.url);
    if (!entry || request.headers.host !== `127.0.0.1:${server.address().port}`) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    socket.on('error', () => socket.destroy());
    const lookup = new AbortController();
    let hold;
    let upstream;
    let downstream;
    const close = () => {
      hold?.release();
      lookup.abort();
      upstream?.terminate();
      downstream?.terminate();
      socket.destroy();
    };
    // A client can send FIN before the upgrade is accepted, leaving the
    // writable half open while there is no WebSocket to finish the handshake.
    socket.once('end', close);
    socket.once('close', () => {
      lookup.abort();
      entry.connections.delete(close);
      upstream?.terminate();
      hold?.release();
    });
    try {
      hold = supervisor.begin(entry.id);
      entry.connections.add(close);
      const target = await endpoint(entry.id, { signal: lookup.signal });
      if (socket.destroyed || paths.get(request.url) !== entry) { close(); return; }
      upstream = new WebSocket(target, { handshakeTimeout: 5000, perMessageDeflate: false });
      upstream.on('error', close);
      upstream.once('close', close);
      upstream.once('open', () => {
        if (socket.destroyed) { close(); return; }
        try {
          sockets.handleUpgrade(request, socket, head, (client) => {
            socket.off('end', close);
            downstream = client;
            client.on('error', close);
            client.once('close', close);
            relay(client, upstream);
            relay(upstream, client);
          });
        } catch { close(); }
      });
    } catch { close(); }
  });

  function relay(from, to) {
    from.on('message', (data, binary) => {
      if (to.readyState !== WebSocket.OPEN) return;
      from.pause();
      to.send(data, { binary }, (error) => {
        if (error) { from.terminate(); to.terminate(); }
        else from.resume();
      });
    });
  }

  function listen() {
    listening ??= new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(server.address().port); });
    });
    return listening;
  }

  return {
    issue(id) {
      const hold = supervisor.begin(id);
      let pending = sessions.get(id);
      if (!pending) {
        pending = supervisor.allocate(id, 'endpoint', async () => {
          const port = await listen();
          const path = `/${randomBytes(32).toString('base64url')}`;
          const entry = { id, connections: new Set() };
          paths.set(path, entry);
          return {
            value: `ws://127.0.0.1:${port}${path}`,
            close() {
              paths.delete(path);
              sessions.delete(id);
              for (const disconnect of entry.connections) disconnect();
            },
          };
        }).then(({ value }) => value).catch((error) => { sessions.delete(id); throw error; });
        sessions.set(id, pending);
      }
      return pending.finally(hold.release);
    },
    async close() {
      if (await listening?.catch(() => null)) await new Promise((resolve) => server.close(resolve));
      sockets.close();
    },
  };
}
