import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { serveFiles } from './serve.mjs';

// Enumerate the pinned tree, including in shallow vendor checkouts.
// Working copies can contain private, generated or ignored files.
export function frontendData(checkout, revision) {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw Error('Invalid EmulatorJS pin');
  const tree = execFileSync('git', ['-C', checkout, 'ls-tree', '-r', '-z', revision, '--', 'data'],
    {encoding:'utf8'});
  const files = [];
  for (const entry of tree.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (path === 'data/emulator.min.js' || path.startsWith('data/cores/') ||
        (path.startsWith('data/compression/') && path !== 'data/compression/extract7z.js') ||
        !/\.(js|css|wasm|json)$/.test(path)) continue;
    if (!/^100(?:644|755) blob /.test(entry) || !path.startsWith('data/'))
      throw Error('Expected a regular tracked EmulatorJS asset');
    files.push(path);
  }
  if (!files.includes('data/loader.js')) throw Error('Missing pinned EmulatorJS loader');
  return files;
}

// The local demo and downstream players need the same patched frontend,
// decoder, renderer modules and matching non-profiled RetroArch archive.
export function emulatorAssets() {
  const routes = new Map([
    ['/disc.js', 'dist/disc.js'],
    ['/data/cores/dolphin-thread-wasm.data', 'emulatorjs-build/dolphin-thread-wasm.data'],
    ['/data/cores/reports/dolphin.json', 'emulatorjs-build/report.json']
  ]);
  const {emulatorjs:[, revision]} = JSON.parse(readFileSync('emulatorjs/revisions.json'));
  for (const path of frontendData('vendor/emulatorjs', revision))
    routes.set('/' + path, 'vendor/emulatorjs/' + path);
  for (const path of readdirSync('emulatorjs-build/dolphin-webgpu', {recursive:true})) {
    if (path.endsWith('.js') || path === 'region-policy.wasm' ||
        /^compiler\/(region|paired)-worker\.wasm$/.test(path))
      routes.set('/data/cores/dolphin-webgpu/' + path, 'emulatorjs-build/dolphin-webgpu/' + path);
  }
  routes.set('/data/src/emulator.js', 'emulatorjs-build/emulator.js');
  routes.set('/data/src/GameManager.js', 'emulatorjs-build/GameManager.js');
  routes.set('/data/compression/extract7z.js', 'emulatorjs-build/extract7z.js');
  return routes;
}

export function emulatorDemoRoutes() {
  const routes = emulatorAssets();
  routes.set('/', 'emulatorjs/index.html');
  routes.set('/player.js', 'emulatorjs/player.js');
  return routes;
}

export function serveEmulatorJS(port = 0) {
  return serveFiles(emulatorDemoRoutes(), port, {blobScripts:true});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log((await serveEmulatorJS(Number(process.env.PORT || 8082))).url);
}
