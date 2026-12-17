// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectRetroArch} from './emulatorjs.mjs';
import {emulatorAssets} from './serve-emulatorjs.mjs';

const version = '4.2.3-2';

// Reject links anywhere in the source path, including parent directories.
// Use the same open file for validation and copying of the release bytes.
function regularFile(path) {
  if (realpathSync(path) !== resolve(path) || !lstatSync(path).isFile())
    throw Error('Expected a regular release input without symlinks');
}

function readAsset(source) {
  if (Buffer.isBuffer(source)) return source;
  regularFile(source);
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error('Expected a regular release input');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Emit an immutable local directory. A missing manifest means that staging
// was interrupted. Never recurse into a build directory with private inputs.
export function bundle(out, assets) {
  const files = {};
  mkdirSync(out);
  for (const [route, source] of [...assets].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!/^\/(?:disc\.js|sources\.json|licenses\/[a-z0-9-]+\.txt|data\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|json|data|wasm))$/.test(route) ||
        route.split('/').some(part => part === '.' || part === '..'))
      throw Error('Invalid EmulatorJS asset route');
    const file = route.slice(1);
    const body = readAsset(source);
    mkdirSync(dirname(join(out, file)), {recursive:true});
    writeFileSync(join(out, file), body, {flag:'wx'});
    files[file] = createHash('sha256').update(body).digest('hex');
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({version, files}, null, 2) + '\n', {flag:'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {index, licenses} = JSON.parse(execFileSync('python3', ['-B', 'scripts/emulatorjs-sources.py'],
    {maxBuffer:8 << 20}));
  const assets = emulatorAssets();
  const frontend = JSON.parse(readAsset('vendor/emulatorjs/package.json'));
  if (frontend.version !== version.split('-')[0]) throw Error('Unexpected EmulatorJS version');
  // Check all disk inputs used by the archive and planner validators before
  // either opens a path. The demo and guest runners keep their path maps.
  for (const path of ['vendor/emulatorjs/data/src/GameManager.js', 'emulatorjs-build/dolphin_libretro.js',
    'emulatorjs-build/dolphin_libretro.wasm', 'compiler/target/wasm32-unknown-unknown/release/region_policy.wasm',
    ...assets.values()]) regularFile(path);
  await inspectRetroArch(assets.get('/data/cores/dolphin-thread-wasm.data'));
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
    if (!bytes.equals(readAsset(assets.get(prefix + name)))) throw Error('Stale region asset ' + name);
    assets.set(prefix + name, bytes);
  }
  assets.set('/sources.json', Buffer.from(JSON.stringify({version, ...index}, null, 2) + '\n'));
  for (const [name, text] of Object.entries(licenses))
    assets.set('/licenses/' + name + '.txt', Buffer.from(text));
  const out = process.argv[2] || 'emulatorjs-build/' + version;
  bundle(out, assets);
  console.log('Staged ' + assets.size + ' Dolphin assets in ' + out);
}
