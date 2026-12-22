// SPDX-License-Identifier: GPL-2.0-or-later
// Local diagnostics only. Never feed these samples into a performance score.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {nativeGuest, nativeProfileReplay, topology} from '../matched-hosts.mjs';
import {regionProfile} from '../region-profile.mjs';
import {fixtures, playbackEnv, snapshot} from '../../playback-suite.mjs';
import {hostComparison} from '../../compare-hosts.mjs';
import {playbackScenes} from '../../compare-playback.mjs';
import {checkBlockInputs, checkCompiler, checkLowering} from '../../rust-regions/gameplay.mjs';
import {checkRecipe} from '../../rust-regions/call-study.mjs';
import {parentMachines} from '../../rust-regions/routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const worker = 'emulatorjs-worker';
const callHosts = ['joint','material','live','reuse',...parentMachines];
const passes = new Map([...parentMachines.map(pass => [pass,pass]),
  ['joint','callJoint'], ['material','callMaterialized'], ['live','callLive'], ['reuse','callReuse'],
  ['direct','pairedBody'], ['split','pairedSplit'], ['words','wordReturn'],
  ['bridge','pairedBridge'], ['merged','pairedMerged']]);
const counted = host => ['paired','multi','transfer'].includes(host);

function build(host) {
  if (host === 'native')
    execFileSync('python3', ['-B','test/desktop/machine/build_native.py','--verify']);
  const files = host === 'native' ? ['test-results/jit64-profile/profile-build.json',
    'test/desktop/session.mjs', 'test/desktop/matched-hosts.mjs'] :
    ['emulatorjs-build/guest/digests.json', 'test/benchmark.mjs', 'test/rust-regions/routes.mjs',
      'test/rust-regions/machine-capture.js', 'test/rust-regions/machine-sample.mjs',
      'test/guest-cpu.mjs', 'test/guest-trace.mjs', 'test/worker-regions.mjs',
      'test/rust-regions/source-snapshot.js', 'test/rust-regions/coverage.js',
      'test/gpr-traffic/plan.mjs', 'libretro-build/host-regions/files.json'];
  if (counted(host) || passes.has(host)) {
    const examples = 'compiler/target/wasm32-unknown-unknown/release/examples/';
    if (counted(host)) files.push('test/rust-regions/' + host + '-probe.js', 'test/gpr-traffic/emit.js');
    files.push('test/rust-regions/expressions.js', 'test/rust-regions/expression-packets.js',
      'test/rust-regions/expression-paths.js');
    if (callHosts.includes(host)) files.push(examples + 'call_region.wasm',
      'test/rust-regions/call-groups.js', 'test/rust-regions/call-region.js',
      'test/rust-regions/branch-check.js');
    else if (host === 'words') files.push(examples + 'word_return.wasm');
    else if (host === 'transfer') files.push('test/rust-regions/transfer-markers.js',
      'test/rust-regions/chain-stub.mjs', 'libretro-build/host-regions/devices/aot-region-module.js');
    else if (host !== 'multi') files.push(examples + 'paired_guard.wasm');
    files.push(examples + 'region_census.wasm');
  }
  if (parentMachines.includes(host)) files.push('test/rust-regions/parent-region.js',
    'test/rust-regions/lower.js', 'test/rust-regions/relocations.js', 'test/rust-regions/swap.js');
  if (passes.has(host))
    files.push('test/rust-regions/live-blocks.js',
      host === 'words' || callHosts.includes(host) ? 'test/rust-regions/word-return.js' : 'test/rust-regions/paired-body.js');
  if (host === 'merged' || host === 'bridge') files.push('test/rust-regions/fallback-layout.js');
  if (host === 'split' || host === 'words' || host === 'bridge' || callHosts.includes(host)) files.push('test/rust-regions/private-assembler.mjs',
    'libretro-build/host-regions/devices/aot-region-module.js');
  return hash(JSON.stringify(files.map(path => [path, hash(readFileSync(path))])));
}

// A direct-code comparison checks both diagnostic receipts against
// the same current checkout. A timing ledger has its own build receipt.
export function verifyBrowserBuild(row) {
  if (!['browser', ...passes.keys()].includes(row.host) || row.build !== build(row.host))
    throw Error('Different machine capture inputs');
}

function browser(out, cpus, paths, host, placement) {
  const env = {...playbackEnv(process.env, 'continue', ...paths),
    BENCH_SCHEDULER:'1', BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', ...(!counted(host) && {BENCH_CPU:'1'}),
    ...(passes.has(host) && {BENCH_RUST_PASS:passes.get(host)}),
    ...(callHosts.includes(host) && {BENCH_CALL_RECIPE:process.env.BENCH_CALL_RECIPE}),
    ...(placement && {BENCH_PLACEMENT_PROFILE:placement.path,
      BENCH_PLACEMENT:placement.id === 'A' ? 'control' : 'weighted',
      ...(placement.id === 'D' && {BENCH_PLACEMENT_BATCH:'1'})}),
    BENCH_RUST_REGIONS:counted(host) ? host : 'machine', BENCH_MACHINE_DIR:out};
  return JSON.parse(execFileSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', worker],
    {env, maxBuffer:8 << 20, timeout:600000, stdio:['ignore','pipe',placement ? 'pipe' : 'inherit']}));
}

export function validate(row) {
  const {host, scene, cpus, result} = row;
  const cadence = new Map(playbackScenes).get(scene);
  if (!cadence) throw Error('Unknown scene');
  const trial = {scene, cpus, cadence, pass:1, target:worker, arm:'continue', refill:'normal'};
  if (host === 'native') return nativeGuest(result, trial);
  if (!['browser', ...passes.keys()].includes(host) && !counted(host)) throw Error('Unknown machine profile');
  hostComparison()(trial, result, {sampled:!counted(host), rustHits:counted(host)});
  if (!counted(host)) regionProfile(result.guest.thread);
  const p = result.preparation.prepared;
  if (passes.has(host)) {
    checkCompiler(p.regionCompiler);
    checkBlockInputs(p);
    if (callHosts.includes(host) && (!p.call?.grouped || p.call.recipe !== row.recipe ||
        ![row.recipe, p.call.inventory].every(v => /^[0-9a-f]{64}$/.test(v))))
      throw Error('Mismatched call profile');
    if (parentMachines.includes(host)) {
      if (scene !== 'E') throw Error('Expected scene E parent capture');
      const triple = host !== 'parentLive';
      if (p.call.triple !== triple || p.call.local !== Number(triple) || p.call.edges !== 1 ||
          p.blockInputs.captured < 3 || p.chainStub || result.rustCall || result.rustHits !== undefined)
        throw Error('Invalid sampled parent receipt');
    }
    checkLowering(['joint','parentTriple'].includes(host) ? 'cpp' : 'rust', p.rust, passes.get(host));
  } else if (counted(host)) {
    checkCompiler(p.regionCompiler);
    if (p.rust.pass !== host || p.blockInputs) throw Error('Wrong machine counters');
  } else if (p.rust || p.blockInputs) throw Error('Changed machine control');
  return result.guest;
}

export function placementCaptureBuild() {
  // Pin the actual instrumenter as well as its CPU-only counterpart.
  return hash(JSON.stringify([build('browser'),build('transfer')]));
}

export async function record(host, folder, inputs, cpus, scene, placement) {
  if ((!['native','browser',...passes.keys()].includes(host) && !counted(host)) ||
      process.env.DOLPHIN_LINUX_GPU !== '1' ||
      !/^[a-z0-9-]+$/.test(folder)) throw Error('Expected machine profile settings');
  if (placement && (!['browser','transfer'].includes(host) || !['A','B','D'].includes(placement.id) ||
      !/^[a-f0-9]{64}$/.test(placement.build) || hash(readFileSync(placement.path)) !== placement.recipe))
    throw Error('Unexpected machine placement');
  const source = fixtures(inputs).get(scene);
  if (!source) throw Error('Bad scene');
  const paths = source();
  const identity = () => hash(JSON.stringify(source().map(snapshot)));
  const row = {host, scene, cpus, siblings:topology(cpus), inputs:identity(), build:build(host)};
  if (callHosts.includes(host)) {
    const bytes = readFileSync(process.env.BENCH_CALL_RECIPE);
    const recipe = JSON.parse(bytes);
    if (recipe.inputs !== row.inputs || recipe.cpus !== cpus ||
        JSON.stringify(recipe.siblings) !== JSON.stringify(row.siblings))
      throw Error('Unmatched machine call recipe');
    row.recipe = hash(bytes);
    if (parentMachines.includes(host)) {
      if (scene !== 'E') throw Error('Expected scene E parent capture');
      checkRecipe(bytes, {...row, plan:'parent'});
    }
  }
  if (placement) {
    const {id,recipe,build} = placement;
    row.placement = {id,recipe,build};
  }
  const root = resolve('test-results', folder);
  mkdirSync(root, {recursive:true, mode:0o700});
  const out = join(root, scene + '-' + host);
  mkdirSync(out, {mode:0o700});
  const evidence = join(out, 'code.json');
  row.result = host === 'native' ?
    await nativeProfileReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus, evidence) :
    browser(out, cpus, paths, host, placement);
  if (placement && hash(readFileSync(placement.path)) !== placement.recipe)
    throw Error('Changed placement recipe');
  if (row.inputs !== identity() || row.build !== build(host)) throw Error('Input or build changed');
  if (host === 'multi' || host === 'transfer') {
    const {prepared:p} = row.result.preparation;
    const r = row.result.guest.regions;
    console.error(JSON.stringify({modules:p.modules, installed:r.installed, declined:p.declined,
      bytes:p.bytes, code:p.codeBytes, liveBytes:r.bytes, mapped:r.mapped, planned:p.entries}));
  }
  const guest = validate(row);
  const bytes = readFileSync(evidence);
  row.code = hash(bytes);
  const profile = JSON.parse(bytes);
  writeFileSync(join(out, 'replay.json'), JSON.stringify(row), {flag:'wx', mode:0o600});
  const stats = host === 'native' ?
    {samples:profile.samples, near:profile.near, far:profile.far, unmatched:profile.unmatched,
      overruns:profile.overruns, dropped:profile.dropped, blocks:profile.blocks.length} :
    host === 'paired' ? {sites:profile.bodies.length, visits:row.result.rustHits,
      passed:profile.bodies.reduce((sum, b) => sum + b.passed, 0)} :
    host === 'transfer' ? {owners:profile.bodies.length, sites:row.result.preparation.prepared.rust.sites,
      transfers:row.result.rustHits} :
    host === 'multi' ? {owners:profile.bodies.length, blocks:row.result.preparation.prepared.rust.blocks,
      visits:row.result.rustHits} :
    {samples:guest.thread.all.cpuProfile.samples, bodies:profile.bodies.length,
      verified:profile.bodies.filter(b => b.ops).length};
  return {scene, host, fields:guest.fields, ...stats};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await record(...process.argv.slice(2))));
