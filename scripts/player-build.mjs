// SPDX-License-Identifier: GPL-2.0-or-later
import {execFileSync} from 'node:child_process';
import {rmSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {digest, fileKind, readAsset} from './player-package.mjs';
import {emulatorAssets} from './serve-emulatorjs.mjs';

const record = 'emulatorjs-build/regular-build.json';
const revision = () => execFileSync('python3', ['-B', 'scripts/emulatorjs-sources.py', '--build-revision'],
  {encoding:'utf8'}).trim();

// Bind a clean source revision to the bytes produced by this invocation.
// Keep this local record outside the package. It guards against accidentally
// shipping an earlier link or a mix of output directories.
export function buildRecord(source, assets) {
  if (!/^sha256:[0-9a-f]{64}$/.test(source)) throw Error('Expected a committed build revision');
  const files = {};
  for (const route of [...assets.keys()].sort()) {
    if (!route.startsWith('/') || fileKind(route.slice(1)) !== 'runtime') throw Error('Invalid runtime route');
    files[route] = digest(readAsset(assets.get(route)));
  }
  return JSON.stringify({source, files}, null, 2) + '\n';
}

export function verifiedOutputs(source, paths, receipt = readAsset(record)) {
  // The writer consumes these exact bytes, even if a subsequent build starts.
  const snapshot = new Map();
  for (const [route, path] of paths) snapshot.set(route, readAsset(path));
  if (buildRecord(source, snapshot) !== receipt.toString())
    throw Error('Source or player outputs changed. Run npm run build:emulatorjs again.');
  return snapshot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  rmSync(record, {force:true});
  const before = revision();
  const run = (command, ...args) => execFileSync(command, args, {stdio:'inherit'});
  for (const target of ['compile', 'build:region-compiler', 'build:libretro']) run('npm', 'run', target);
  run('python3', '-B', 'scripts/build-emulatorjs.py');
  run('node', 'scripts/stage-emulatorjs.mjs');
  run('node', 'scripts/package-emulatorjs.mjs');
  if (before && before === revision()) {
    writeFileSync(record, buildRecord(before, emulatorAssets()), {flag:'wx'});
  } else {
    console.warn('Development build only. Commit changes and rebuild before packaging.');
  }
}
