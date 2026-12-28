// Network-disabled Docker fixture. Only the MCP bridge stays outside the
// forward proxy. Never open a connection to the requested destination.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { buffer } from 'node:stream/consumers';
import { safe } from './engine-refusal.mjs';

export async function intercept(handle, fail, credentials) {
  const sockets = new Set();
  const pending = new Set();
  async function route(req, res, origin) {
    let target = 'invalid';
    try {
      const url = new URL(req.url, origin);
      target = safe(url.host) + safe(url.pathname);
      if (origin && url.origin !== origin) throw new Error();
      const body = await buffer(req);
      const request = new Request(url, {
        method: req.method, headers: req.headers, ...(body.length && { body }),
      });
      const response = await handle(request, target);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { fail('path ' + target); res.writeHead(500).end(); }
  }
  function serve(req, res, origin) {
    const task = route(req, res, origin);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  const proxy = createServer((req, res) => serve(req, res));
  proxy.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  proxy.on('connect', async (req, socket, head) => {
    try {
      const { origin, host, hostname } = new URL('https://' + req.url);
      const server = createTlsServer(await credentials(hostname.replace(/^\[|\]$/g, '')),
        (req, res) => serve(req, res, origin));
      server.on('tlsClientError', () => fail('TLS ' + safe(host)));
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head);
      server.emit('connection', socket);
    } catch { fail('CONNECT ' + safe(req.url)); socket.destroy(); }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = 'http://127.0.0.1:' + proxy.address().port;
  return {
    env: { HTTP_PROXY: address, HTTPS_PROXY: address, ALL_PROXY: address, NO_PROXY: '127.0.0.1',
      http_proxy: address, https_proxy: address, all_proxy: address, no_proxy: '127.0.0.1' },
    async close() {
      proxy.close();
      for (const socket of sockets) socket.destroy();
      await Promise.all(pending);
    },
  };
}
