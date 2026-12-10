'use strict';

const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { exportStaticSite } = require('../src/static-export');
const { loadStaticTransport } = require('../src/browser/static-transport');

const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function startStaticSite(t, fixture, extraOptions = {}) {
  const { directory, codexHome, repo } = fixture;
  const out = extraOptions.out || path.join(directory, 'exported-viewer');
  await exportStaticSite({ source: 'codex', codexHome, repo, projectPathSemantics: 'posix', ...extraOptions, out });
  const directoryPrefix = '/viewer/';
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method !== 'GET' || !url.pathname.startsWith(directoryPrefix)) throw new Error('Not a static file');
      const relative = decodeURIComponent(url.pathname.slice(directoryPrefix.length)) || 'index.html';
      const filename = path.resolve(out, relative);
      if (!filename.startsWith(path.resolve(out) + path.sep)) throw new Error('Outside static root');
      const contents = await fs.readFile(filename);
      response.writeHead(200, { 'content-type': mime[path.extname(filename)] || 'application/octet-stream' });
      response.end(contents);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}${directoryPrefix}`;
  const transport = await loadStaticTransport(url);
  if (!transport) throw new Error('Exported viewer config could not be served');
  return { out, origin, url, transport };
}

module.exports = { startStaticSite };
