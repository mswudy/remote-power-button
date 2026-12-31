/*
 * Tiny static file server for local preview and E2E tests.
 *
 *   node tests/serve.mjs            -> http://127.0.0.1:4173/
 *   node tests/serve.mjs --port 5000
 *
 * It serves only the static panel files (the same set you deploy) and adds
 * no build step.  For an HTTPS preview use your real static hosting / reverse
 * proxy; see README.md.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PANEL_ROOT = path.resolve(HERE, '..');

const ALLOWED = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/app.js', 'app.js'],
  ['/core.js', 'core.js'],
  ['/styles.css', 'styles.css'],
  ['/vendor/mqtt.min.js', 'vendor/mqtt.min.js'],
  ['/vendor/mqtt.LICENSE.md', 'vendor/mqtt.LICENSE.md'],
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export async function startStaticServer(options = {}) {
  const root = path.resolve(options.root || PANEL_ROOT);
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 0 : options.port;

  const server = http.createServer(async (req, res) => {
    const baseHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { ...baseHeaders, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch (error) {
      res.writeHead(400, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    const relative = ALLOWED.get(pathname);
    if (!relative) {
      res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const filePath = path.resolve(root, relative);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    try {
      const data = await fs.readFile(filePath);
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Content-Length': data.length,
      });
      if (method === 'HEAD') res.end();
      else res.end(data);
    } catch (error) {
      res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    host,
    url: `http://${host}:${actualPort}/`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  let port = 4173;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--port' && args[i + 1]) {
      port = Number(args[i + 1]);
      i += 1;
    } else if (args[i].startsWith('--port=')) {
      port = Number(args[i].slice('--port='.length));
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('无效端口。用法：node tests/serve.mjs [--port 4173]');
    process.exit(1);
  }
  const server = await startStaticServer({ port });
  console.log('电源键远程控制页本地预览：');
  console.log('  ' + server.url);
  console.log('仅监听 127.0.0.1。按 Ctrl+C 停止。');
  console.log('提示：localhost/127.0.0.1 属于安全上下文，crypto.randomUUID() 可用；');
  console.log('      若从局域网 IP 通过 http 打开，页面会因不是安全上下文而禁止发送操作。');
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export default startStaticServer;
