import { pathToFileURL } from 'node:url';
import { serveFiles } from './serve.mjs';

export function serveLibretro(port = 0, test = false) {
  const routes = new Map([
    ['/', 'libretro/index.html'],
    ['/player.js', 'libretro/player.js'],
    ['/worker.js', 'libretro/worker.js'],
    ['/dolphin_libretro.js', 'libretro-build/runtime/dolphin_libretro.js'],
    ['/dolphin_libretro.wasm', 'libretro-build/runtime/dolphin_libretro.wasm']
  ]);
  if (test) routes.set('/probe.js', 'test/libretro-probe.js');
  return serveFiles(routes, port);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log((await serveLibretro(Number(process.env.PORT || 8081))).url);
}
