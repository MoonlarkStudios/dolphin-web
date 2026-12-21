// SPDX-License-Identifier: GPL-2.0-or-later
import {execFileSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectRetroArch} from './emulatorjs.mjs';
import {emulatorAssets} from './serve-emulatorjs.mjs';
import {verifiedOutputs} from './player-build.mjs';
import {prepareFrontend} from './release-frontend.mjs';
import {core, digest, fileKind, readAsset, regularFile, verifyPackage, version} from './player-package.mjs';

// Emit an immutable local directory. A missing manifest means that staging
// was interrupted. Never recurse into a build directory with private inputs.
export function bundle(out, assets) {
  const files = {};
  mkdirSync(out);
  for (const [route, source] of [...assets].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!route.startsWith('/')) throw Error('Invalid EmulatorJS asset route');
    const file = route.slice(1);
    fileKind(file);
    const body = readAsset(source);
    mkdirSync(dirname(join(out, file)), {recursive:true});
    writeFileSync(join(out, file), body, {flag:'wx'});
    files[file] = digest(body);
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({version, files}, null, 2) + '\n', {flag:'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {index, licenses} = JSON.parse(execFileSync('python3', ['-B', 'scripts/emulatorjs-sources.py'],
    {maxBuffer:8 << 20}));
  const paths = emulatorAssets();
  const frontend = JSON.parse(readAsset('vendor/emulatorjs/package.json'));
  if (frontend.version !== version.split('-')[0]) throw Error('Unexpected EmulatorJS version');
  // Check all disk inputs used by the archive and planner validators before
  // either opens a path. The demo and guest runners keep their path maps.
  for (const path of ['vendor/emulatorjs/data/src/GameManager.js', 'emulatorjs-build/dolphin_libretro.js',
    'emulatorjs-build/dolphin_libretro.wasm', 'compiler/target/wasm32-unknown-unknown/release/region_policy.wasm',
    ...paths.values()]) regularFile(path);
  const files = await inspectRetroArch(paths.get('/' + core));
  const assets = verifiedOutputs(index.components['dolphin-web'].revision, paths);
  prepareFrontend(assets,files);
  const {regionAssets} = await import('./region-assets.mjs');
  const {modules} = await import('./host-sources.mjs');
  const planner = regionAssets();
  const allowed = new Set(['host.js', 'replay.js', ...planner.keys(),
    ...modules.filter(path => path !== 'src/upstream-discio-worker.js').map(path => path.slice(4))]);
  const prefix = '/data/cores/dolphin-webgpu/';
  for (const route of assets.keys()) {
    if (route.startsWith(prefix) && !allowed.has(route.slice(prefix.length)))
      throw Error('Unexpected staged GPU asset');
  }
  for (const name of allowed) {
    if (!assets.has(prefix + name)) throw Error('Missing staged asset ' + name);
  }
  for (const [name, bytes] of planner) {
    if (!bytes.equals(assets.get(prefix + name))) throw Error('Stale region asset ' + name);
  }
  assets.set('/sources.json', Buffer.from(JSON.stringify({version, ...index}, null, 2) + '\n'));
  for (const [name, text] of Object.entries(licenses))
    assets.set('/licenses/' + name + '.txt', Buffer.from(text));
  const out = process.argv[2] || 'emulatorjs-build/' + version;
  bundle(out, assets);
  const {manifestSha256} = verifyPackage(out);
  console.log('Staged', assets.size, 'Dolphin assets in', out, 'with manifest SHA-256', manifestSha256);
}
