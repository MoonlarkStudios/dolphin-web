// SPDX-License-Identifier: GPL-2.0-or-later
// Local only. Run from the Dolphin Web root with the pinned DOLPHIN_SOURCE.
// node scripts/qualification/package.mjs OUT [--build-worker] [--isolate-assembly] [--placement] [--direct[=register-save]]
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {inspectRetroArch} from '../emulatorjs.mjs';
import {core, digest, fileKind, readAsset, regularFile, version} from '../player-package.mjs';
import {emulatorAssets} from '../serve-emulatorjs.mjs';
import {BatchPipeline} from '../../test/rust-regions/pipeline.js';
import {encode, extra, gpu, placementFiles, snapshot, worker} from './snapshot.mjs';
import {directArtifact,directBuild,directReceipt} from './direct-package.mjs';
import {dispatchArtifact} from './dispatch-package.mjs';

const target = 'compiler/target/wasm32-unknown-unknown/release/';

async function checkCore(assets, path, build) {
  const names = ['build.json', 'core.json', 'dolphin_libretro.js', 'dolphin_libretro.wasm', 'license.txt'];
  for (const name of [...names.map(name => build + name), 'vendor/emulatorjs/data/src/GameManager.js'])
    regularFile(name);
  const listing = execFileSync('7z', ['l', '-slt', '-ba', path], {encoding:'utf8'});
  const members = Array.from(listing.matchAll(/^Path = (.+)$/gm), match => match[1]).sort();
  if (JSON.stringify(members) !== JSON.stringify(names))
    throw Error('Unexpected regular archive members');
  await inspectRetroArch(path,build,false,true,false);
  const linked = readAsset(build + 'dolphin_libretro.wasm');
  // This identifies the Libretro state envelope. A successful save / load
  // across two different cores still requires a real replay.
  if (!linked.includes('aff2fd53-1')) throw Error('Unexpected Dolphin state envelope');
  const archive = digest(assets.get(core));
  const buildStart = 1 + parseInt(archive.slice(0, 12), 16);
  const report = {...JSON.parse(readAsset('emulatorjs/core.json')), buildStart};
  if (JSON.stringify(report) !== assets.get('data/cores/reports/dolphin.json').toString() ||
      digest(readAsset(path)) !== archive)
    throw Error('Stale Dolphin archive or report');
  return {archive, wasm:digest(linked), js:digest(readAsset(build + 'dolphin_libretro.js'))};
}

async function baselineAssets(direct) {
  const build = direct ? directBuild : 'emulatorjs-build/';
  const receipt = direct && directReceipt();
  const {modules} = await import('../host-sources.mjs');
  const {regionAssets} = await import('../region-assets.mjs');
  const paths = emulatorAssets();
  if (direct) {
    paths.set('/'+core,build+'dolphin-thread-wasm.data');
    paths.set('/data/cores/reports/dolphin.json',build+'report.json');
  }
  const frontend = JSON.parse(readAsset('vendor/emulatorjs/package.json'));
  if (frontend.version !== version.split('-')[0]) throw Error('Unexpected EmulatorJS version');
  regularFile(target + 'region_policy.wasm');
  const planner = regionAssets();
  // Match the production allowlist. Do not recurse into guest, fixture or
  // developer data directories or expose ignored files from either checkout.
  const allowed = new Set(['host.js', 'replay.js', ...planner.keys(),
    ...modules.filter(path => path !== 'src/upstream-discio-worker.js').map(path => path.slice(4))]);
  const assets = new Map();
  for (const [route, path] of paths) {
    const name = route.slice(1);
    if (!route.startsWith('/') || fileKind(name) !== 'runtime' ||
        (name.startsWith(gpu) && !allowed.delete(name.slice(gpu.length))))
      throw Error('Unexpected staged player asset');
    assets.set(name, readAsset(path));
  }
  if (allowed.size) throw Error('Incomplete staged player');
  for (const [name, bytes] of planner) {
    if (!bytes.equals(assets.get(gpu + name))) throw Error('Stale region asset ' + name);
  }
  const linked = await checkCore(assets, paths.get('/' + core), build);
  if (direct && (linked.wasm !== receipt['dolphin_libretro.wasm'] || linked.js !== receipt['dolphin_libretro.js']))
    throw Error('Direct lab changed during publication');
  const {revision, dolphinRevision} = JSON.parse(readAsset('scripts/runtime.json'));
  assets.set('sources.json', encode({developmentOnly:true, version, linked, revision, dolphinRevision,
    frontendPins:JSON.parse(readAsset('emulatorjs/revisions.json'))}));
  assets.set('licenses/emulatorjs.txt', readAsset('vendor/emulatorjs/LICENSE'));
  assets.set('licenses/wasm-dolphin.txt', readAsset(build + 'license.txt'));
  return assets;
}

export async function checkWorker(bytes) {
  const pipeline = new BatchPipeline(await WebAssembly.compile(bytes));
  // The synthetic dead GPR load and fold from the batch differential
  // suite exercise both imports, the v1 entry point and the private heap.
  const code = Buffer.from('01097f20002802142108410121082000200841016a21091a0b', 'hex');
  const result = pipeline.lower({code, relocs:[]});
  if (Buffer.from(result.code).toString('hex') !== '01097f41012108200841016a21090b' ||
      pipeline.report().changed !== 1)
    throw Error('Qualification worker failed the synthetic batch check');
}

export async function packageQualification(out, buildWorker, isolateAssembly = false, placement = false, direct = false) {
  if (direct && (placement || isolateAssembly)) throw Error('Expected an isolated direct compiler pair');
  const abi = direct === true ? 'paired_v1' : direct;
  const selected = direct === false ? null : directArtifact(abi);
  const exits = placement && !isolateAssembly && dispatchArtifact();
  if (buildWorker) {
    const build = args => execFileSync('cargo', ['build', '--target-dir', 'target', '--locked', '--offline',
      '--release', '--target', 'wasm32-unknown-unknown', ...args], {cwd:resolve('compiler'), stdio:'inherit'});
    build(['-p', 'region-worker', ...(placement ? ['-p', 'region-placement'] : [])]);
    // --example must not filter the mandatory batch worker build.
    if (selected) build(selected.build);
    if (exits) build(exits.build);
  }
  // Reproduce a prior cumulative study without overwriting the active
  // Rust target. Only an inline placement package may opt into this input.
  const archived = exits && !buildWorker ? process.env.DOLPHIN_PLACEMENT_WORKER : undefined;
  const bytes = readAsset(archived ?? target + 'region_worker.wasm');
  await checkWorker(bytes);
  const additions = new Map([[worker, bytes],
    [extra + 'adapter.js', readAsset('scripts/qualification/adapter.js')]]);
  for (const name of ['pipeline.js', 'lower.js', 'relocations.js', 'swap.js'])
    additions.set(extra + name, readAsset('test/rust-regions/' + name));
  if (isolateAssembly) additions.set(extra + 'assembly.js', readAsset('scripts/qualification/assembly.js'));
  const files = list => new Map(Array.from(list, ([name,path]) => [name,readAsset(path)]));
  return snapshot(out, await baselineAssets(direct), additions, placement && files(placementFiles),
    selected && files(selected.files),abi,exits && files(exits.files));
}

export function packageOptions([out, ...options]) {
  const paired = options.includes('--direct'), save = options.includes('--direct=register-save');
  if (!out || out.startsWith('-') || new Set(options).size !== options.length ||
      (paired && save) || options.some(option => !['--build-worker', '--isolate-assembly',
        '--placement', '--direct', '--direct=register-save'].includes(option)))
    throw Error('Usage: node scripts/qualification/package.mjs OUT [--build-worker] [--isolate-assembly] [--placement] [--direct[=register-save]]');
  return [out,options.includes('--build-worker'),options.includes('--isolate-assembly'),
    options.includes('--placement'),save ? 'register_save_v1' : paired];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await packageQualification(...packageOptions(process.argv.slice(2))));
}
