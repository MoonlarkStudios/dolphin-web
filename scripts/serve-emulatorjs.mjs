import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { serveFiles } from './serve.mjs';

// The local demo and downstream players need the same patched frontend,
// decoder, renderer modules and matching non-profiled RetroArch archive.
export function emulatorAssets() {
  const routes = new Map([
    ['/disc.js', 'dist/disc.js'],
    ['/data/cores/dolphin-thread-wasm.data', 'emulatorjs-build/dolphin-thread-wasm.data'],
    ['/data/cores/reports/dolphin.json', 'emulatorjs-build/report.json']
  ]);
  for (const path of readdirSync('vendor/emulatorjs/data', {recursive:true})) {
    if (path === 'emulator.min.js') continue; // Only the staged sources have Dolphin hooks.
    if (/\.(js|css|wasm|json)$/.test(path) && !path.startsWith('cores/'))
      routes.set('/data/' + path, 'vendor/emulatorjs/data/' + path);
  }
  for (const path of readdirSync('emulatorjs-build/dolphin-webgpu', {recursive:true})) {
    if (path.endsWith('.js') || path === 'region-policy.wasm')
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
