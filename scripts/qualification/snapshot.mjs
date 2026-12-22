// SPDX-License-Identifier: GPL-2.0-or-later
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync,
  rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {placementHooks, placementLabInputs as placementInputs} from '../../test/rust-regions/placement-routes.mjs';
import {core, digest, fileKind, readAsset, verifyPackage, version} from '../player-package.mjs';
import {directAssets} from './direct-package.mjs';
import {dispatchAssets} from './dispatch-package.mjs';

export const gpu = 'data/cores/dolphin-webgpu/';
export const planner = gpu + 'regions.js';
export const extra = gpu + 'qualification/';
export const worker = extra + 'region-worker.wasm';
export const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

const placementRoot = gpu + 'placement/';
const hook = '    let done;\n    optimizer.addEventListener(';
export const placementFiles = new Map([
  ['setup.js','scripts/qualification/setup.js'],
  ['plan.js','test/gpr-traffic/plan.mjs'],
  ...placementInputs.map(path => [basename(path),path])
]);

// Both lab snapshots get exactly the same hooks before publication. Never
// enumerate a training directory or take an asset name from the profile.
function withPlacement(assets, files) {
  if (files.size !== placementFiles.size || [...placementFiles.keys()].some(name => !files.has(name)))
    throw Error('Unexpected placement assets');
  const policy = new WebAssembly.Module(files.get('region_placement.wasm'));
  const names = new Set(WebAssembly.Module.exports(policy).filter(e => e.kind === 'function').map(e => e.name));
  if (WebAssembly.Module.imports(policy).length ||
      ['begin_v1','member_v1','edge_v1','plan_v1','cluster_v1'].some(name => !names.has(name)))
    throw Error('Incompatible placement policy');
  const optimizer = gpu + 'devices/aot-optimizer.js', translator = gpu + 'devices/aot-orchestrator.js';
  const [source,grow] = placementHooks(assets.get(optimizer).toString(),assets.get(translator).toString(),true);
  const text = assets.get(planner).toString();
  const start = '      await optimizer.start({resume:false});';
  if (text.split(hook).length !== 2 || text.split(start).length !== 2 || text.indexOf(start) < text.indexOf(hook))
    throw Error('Unexpected placement planner');
  const shared = new Map(assets);
  for (const [name,bytes] of files) shared.set(placementRoot + name,bytes);
  shared.set(optimizer,Buffer.from(source));
  shared.set(translator,Buffer.from(grow));
  shared.set(planner,Buffer.from("import {observePlan} from './placement/plan.js';\n" +
    "import {checkPlacement} from './placement/setup.js';\n" +
    text.replace(hook,'    if (globalThis.placementStudy) observePlan(core);\n' + hook)
      .replace(start,'      checkPlacement();\n' + start)));
  return shared;
}

export function instrument(source, sha256, isolated = false, placement = false) {
  const text = source.toString('utf8');
  if (text.split(hook).length !== 2 || !/^[0-9a-f]{64}$/.test(sha256))
    throw Error('Unexpected qualification planner or digest');
  if (isolated) {
    const options = '{...assemble, fragmentEntries:Boolean(keyParts.codegenMask & (1 << 16))}';
    const release = "      signal.removeEventListener('abort', cancel);";
    if (text.split('assembleOptions:' + options).length !== 2 || text.split(release).length !== 2)
      throw Error('Unexpected qualification assembly hooks');
    return Buffer.from("import {attachAssembly} from './qualification/assembly.js';\n" +
      text.replace(hook, "    const closeAssembly = await attachAssembly(core, optimizer, " + options +
        ", {...keyParts, layout}, signal, '" + sha256 + "');\n" + hook)
        .replace(release, release + '\n      closeAssembly(done);'));
  }
  const combine = placement ? ', globalThis.placementStudy ? combinePlacement : undefined' : '';
  return Buffer.from(
    (placement ? "import {combinePlacement} from './placement/setup.js';\n" : '') +
    "import {attachQualification} from './qualification/adapter.js';\n" +
    "import {BatchPipeline} from './qualification/pipeline.js';\n" +
    text.replace(hook, "    await attachQualification(core, optimizer, BatchPipeline, " +
      "{...keyParts, layout}, signal, '" + sha256 + "'" + combine + ");\n" + hook));
}

// Link only from a verified, content-addressed snapshot. Build outputs
// change in place and must never be linked to a snapshot.
function publish(root, temp, assets, baseline) {
  const files = {};
  for (const name of [...assets.keys()].sort()) {
    fileKind(name);
    files[name] = digest(assets.get(name));
  }
  const manifest = encode({version, files});
  const manifestSha256 = digest(manifest);
  const destination = join(root, manifestSha256);
  if (!existsSync(destination)) {
    const dir = join(temp, manifestSha256);
    mkdirSync(dir);
    for (const name of Object.keys(files)) {
      const path = join(dir, name);
      mkdirSync(dirname(path), {recursive:true});
      if (baseline?.files[name] === files[name])
        linkSync(join(root, baseline.directory, name), path);
      else writeFileSync(path, assets.get(name), {flag:'wx', mode:0o400});
    }
    writeFileSync(join(dir, 'manifest.json'), manifest, {flag:'wx', mode:0o400});
    verifyPackage(dir);
    renameSync(dir, destination);
  } else if (verifyPackage(destination).manifestSha256 !== manifestSha256) {
    throw Error('Unexpected qualification snapshot identity');
  }
  return {directory:manifestSha256, manifestSha256, files};
}

export function snapshot(out, assets, additions, placement, direct, abi = 'paired_v1', exits) {
  const assembly = extra + 'assembly.js';
  const isolated = additions.has(assembly);
  const required = ['adapter.js', 'pipeline.js', 'lower.js', 'relocations.js', 'swap.js',
    'region-worker.wasm'].map(name => extra + name);
  if ((direct && (placement || isolated)) || (exits && (!placement || isolated)) ||
      [...assets.keys()].some(name => name.startsWith(extra) || name.startsWith(placementRoot) ||
        name.startsWith(gpu+'direct/')) ||
      additions.size !== required.length + Number(isolated) || required.some(name => !additions.has(name)))
    throw Error('Unexpected qualification asset scope');
  if (placement) assets = withPlacement(assets,placement);
  if (exits) assets = dispatchAssets(assets,gpu,exits);
  const selected = direct ? directAssets(assets,gpu,direct,abi) : null;
  if (selected) assets = selected.shared;
  const root = resolve(out);
  mkdirSync(root, {recursive:true, mode:0o700});
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== root)
    throw Error('Expected a private qualification directory without symlinks');
  const index = 'qualification.json';
  const current = join(root,index);
  if (existsSync(current)) {
    const prior = JSON.parse(readAsset(current));
    if (Boolean(prior.placement) !== Boolean(placement)) throw Error('Use a separate lab for placement');
    if (Boolean(prior.direct) !== Boolean(selected) || prior.direct?.abi !== selected?.direct.abi)
      throw Error('Use a separate lab for direct compilation');
  }
  const temp = mkdtempSync(join(root, '.qualification-'));
  try {
    const sha256 = digest(additions.get(worker));
    const candidate = new Map([...assets, ...additions]);
    candidate.delete(assembly);
    // ROMD's v1 pair verifies a batch worker in every candidate. In a
    // direct comparison the planner imports only the selected direct worker.
    candidate.set(planner, selected?.candidate ?? instrument(assets.get(planner), sha256, false, Boolean(placement)));
    const baseline = publish(root, temp, assets);
    const inline = publish(root, temp, candidate, baseline);
    let rust = inline;
    if (isolated) {
      candidate.set(assembly, additions.get(assembly));
      candidate.set(planner, instrument(assets.get(planner), sha256, true));
      rust = publish(root, temp, candidate, inline);
    }
    const pin = ({directory, manifestSha256}) => ({directory, manifestSha256});
    const record = {
      schemaVersion:1, developmentOnly:true, version, emulatorJsVersion:version.split('-')[0],
      stateVersion:'4.2.3-1', coreSha256:baseline.files[core],
      baseline:pin(baseline), rust:pin(rust),
      ...(placement && {placement:true}),
      ...(selected && {direct:selected.direct}),
      ...(isolated && {assembly:'worker', inline:pin(inline)}),
      worker:{file:worker, sha256, abi:'region.batch_v1'}
    };
    writeFileSync(join(temp, index), encode(record), {flag:'wx', mode:0o600});
    // The host separately owns active.json. It can continue using either
    // old snapshot while this pointer is atomically replaced.
    renameSync(join(temp, index), join(root, index));
    return record;
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
}
