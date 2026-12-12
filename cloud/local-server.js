'use strict';
// Local development server for the cloud relay: the real router + domain on an in-memory store.
// Binds 127.0.0.1 only. For development and automated end-to-end tests; nothing is persisted.
// Usage: node cloud/local-server.js [port]   (default 47700)
const http = require('node:http');
const { route } = require('./src/handler');
const { createDomain } = require('./src/domain');
const { MemoryStore } = require('./src/store-memory');

function startLocalCloud({ port = 0, now } = {}) {
  const store = new MemoryStore();
  const domain = createDomain({ store, now });
  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= 8192) chunks.push(c);
    });
    req.on('end', async () => {
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      const u = new URL(req.url, 'http://x');
      const out = await route(domain, { method: req.method, path: u.pathname, query: u.search.slice(1), headers, body: Buffer.concat(chunks).toString('utf8'), ip: req.socket.remoteAddress || '' });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
    server, store, domain, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => (server.close(() => r()), server.closeAllConnections())),
  })));
}
module.exports = { startLocalCloud };
if (require.main === module) {
  startLocalCloud({ port: Number(process.argv[2] || 47700) }).then((s) => console.log(`local cloud relay (in-memory): ${s.url}`));
}
