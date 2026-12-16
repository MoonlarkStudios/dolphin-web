// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectRetroArch} from './emulatorjs.mjs';
import {emulatorAssets} from './serve-emulatorjs.mjs';

const version = '4.2.3-1';

// Emit an immutable local directory. A missing manifest means that staging
// was interrupted. Never recurse into a build directory with private inputs.
export function bundle(out, assets) {
  const files = {};
  mkdirSync(out);
  for (const [route, source] of assets) {
    if (!/^\/(?:disc\.js|data\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|json|data|wasm))$/.test(route) ||
        route.split('/').some(part => part === '.' || part === '..'))
      throw Error('Invalid EmulatorJS asset route');
    const file = route.slice(1);
    const body = readFileSync(source);
    mkdirSync(dirname(join(out, file)), {recursive:true});
    writeFileSync(join(out, file), body, {flag:'wx'});
    files[file] = createHash('sha256').update(body).digest('hex');
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({version, files}, null, 2) + '\n', {flag:'wx'});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const assets = emulatorAssets();
  const frontend = JSON.parse(readFileSync('vendor/emulatorjs/package.json'));
  if (frontend.version !== version.split('-')[0]) throw Error('Unexpected EmulatorJS version');
  await inspectRetroArch(assets.get('/data/cores/dolphin-thread-wasm.data'));
  const out = process.argv[2] || 'emulatorjs-build/' + version;
  bundle(out, assets);
  console.log('Staged ' + assets.size + ' Dolphin assets in ' + out);
}
