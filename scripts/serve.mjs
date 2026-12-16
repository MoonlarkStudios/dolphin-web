import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

const types = { '.data': 'application/octet-stream', '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm' };
export async function serve(port = 0, {direct = false, regions = false, transform} = {}) {
  const routes = new Map([['/', 'demo/index.html'], ['/demo.js', 'demo/demo.js']]);
  if (regions && !direct) throw Error('Regions require the direct host');
  const root = direct ? 'libretro-build/host' + (regions ? '-regions' : '') : 'dist';
  const files = direct ? JSON.parse(readFileSync(root + '/files.json')) : readdirSync(root, {recursive:true});
  for (const name of files) {
    if (Object.hasOwn(types, extname(name))) routes.set('/player/' + name.replaceAll('\\', '/'), root + '/' + name);
  }
  return serveFiles(routes, port, {transform});
}

export async function serveFiles(routes, port = 0, {blobScripts = false, transform} = {}) {
  const server = createServer((req, res) => {
    const route = req.url.split('?')[0];
    const path = routes.get(route);
    if (!path || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[extname(path)],
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'" + (blobScripts ? ' blob:' : '') + "; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'"
    });
    if (req.method === 'HEAD') return res.end();
    const body = readFileSync(path);
    res.end(transform ? transform(route, body) : body);
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => server.close() };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log((await serve(Number(process.env.PORT || 8080), {
    direct:process.argv.includes('--direct'), regions:process.argv.includes('--regions')
  })).url);
}
