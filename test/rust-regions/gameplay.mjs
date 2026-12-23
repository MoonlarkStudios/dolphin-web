// SPDX-License-Identifier: GPL-2.0-or-later
// Linux timing. Separate instrumented runs establish actual execution.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {hostComparison} from '../compare-hosts.mjs';
import {withMeasurement} from '../measurement.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {checkCores, nativeGuest, nativeReplay, topology, verifyBuild} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {score} from './score.mjs';
import {replayHistory} from './replay-identity.mjs';
import {coverageSummary, sourceSummary} from './weights.mjs';
import {censusPasses, checkCensus} from './census.js';
import {passCounters, researchCounters, timingPasses, validCycleGrowth, validForwardGrowth,
  validRepeatGrowth, validTableSize, validWordSize} from './lower.js';
import {candidates as lowerings, isPipeline, stages} from './pipeline.js';
import {validEdgeSize, validEscapeGrowth} from './relocations.js';
import {validSwapSize} from './swap.js';
import {analysisPath, callPasses, callPath, censusPath, researchWorkerPath, directWorkerPath,
  pairedCallPasses, pairedPath, restorePath, savePath, sourcePath, workerPath, wordReturnPath} from './routes.mjs';
import {checkPairedHits} from './paired-counts.mjs';
import {checkWordHits} from './word-counts.mjs';
import {placementInputs} from './placement-routes.mjs';
import {chainInputs} from './chain-stub.mjs';
import {gatherInputs} from './gather-store.mjs';
import {dispatchInputs,dualEmitter} from './dispatch-routes.mjs';
import {registerRunInputs} from './register-routes.mjs';
import {publicPairInputs} from './public-pair-routes.mjs';
import {endianInputs} from './endian-routes.mjs';
import {scalarInputs} from './scalar-routes.mjs';
import {loadInputs} from './load-routes.mjs';
import {returnInputs} from './return-routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const save = (path, bytes) => writeFileSync(path, bytes, {flag:'wx', mode:0o600});
const worker = 'emulatorjs-worker';
const compilerVersion = 0x72c00025;
const pairedPass = pass => ['pairedBody', 'pairedSplit', 'pairedMerged', 'pairedBridge'].includes(pass);
const blockPasses = ['blocks', 'blockBatch', 'blockSource', 'blockPaths', 'pairedBody', 'pairedSplit',
  'pairedMerged', 'pairedBridge', 'wordReturn', ...callPasses];
const candidates = [...lowerings, ...blockPasses];
const counters = {...passCounters, ...researchCounters};

// The five Linux fixtures use fused multiply-add with FPRF off. Pin the
// loaded core independently of the staged files, plan and earlier rows.
export function checkCompiler(current) {
  const {version, mask, layout} = current ?? {};
  if (version !== compilerVersion || mask !== 0x48270000 || layout !== 0x225b3795)
    throw Error('Changed region compiler or layout');
}

const censusPass = pass => censusPasses.includes(pass) && pass !== 'flow';
const sampled = pass => pass === 'coverage' || pass === 'source';
const diagnostic = pass => censusPass(pass) || sampled(pass);
const analysisWorker = pass => blockPasses.includes(pass) || pass === 'selection' || pass === 'sourceSelection';

export function trials(cpus, candidate = 'registers') {
  if (callPasses.includes(candidate)) throw Error('Use the call study runner');
  if (['pairedMerged', 'pairedBridge'].includes(candidate)) throw Error('Use the fallback study runner');
  if (!candidates.includes(candidate) && !diagnostic(candidate)) throw Error('Unknown candidate');
  // Only scene E has a hot exact joined match in the five-scene study.
  // Preserve both original orders. The resulting pair cannot be scored
  // as a full five-scene campaign.
  if (candidate === 'wordReturn') return trials(cpus, 'blocks').filter(t => t.scene === 'E');
  if (diagnostic(candidate)) {
    const pair = trials(cpus).filter(t => t.pass === 1 && ['cpp','hits'].includes(t.kind));
    if (censusPass(candidate)) return pair;
    return pair.map(t => t.kind === 'cpp' ? t : {...t, kind:'sample', file:t.scene + '-sample-1.json'});
  }
  parseCpus(cpus, 4);
  const scenes = [...playbackScenes];
  scenes.unshift(scenes.pop());
  return [1, 2].flatMap(pass => scenes.flatMap(([scene, cadence], i) => {
    const order = ['native','cpp','rust'];
    if ((i + pass) % 2 === 0) order.reverse();
    if (pass === 1) order.unshift('hits');
    return order.map(kind => ({scene, cadence, pass, cpus, arm:'continue', refill:'normal', kind,
      target:kind === 'native' ? 'desktop' : worker, file:[scene, kind, pass].join('-') + '.json'}));
  }));
}

export function build(candidate) {
  const placed = candidate === 'placedCalls';
  if (placed) candidate = 'parentInline';
  const compose = candidate === 'callCompose';
  if (compose) candidate = 'callLive';
  const extra = [workerPath, 'test/rust-regions/lower.js', 'test/gpr-traffic/emit.js',
    'test/rust-regions/census.js', 'test/rust-regions/pipeline.js', 'test/rust-regions/relocations.js',
    'test/rust-regions/swap.js'];
  if (censusPass(candidate) || candidate === 'blockSource') extra.push(censusPath, 'test/rust-regions/call-sites.js',
    'test/rust-regions/carry-sites.js', 'test/rust-regions/selection.js', 'test/rust-regions/expression-paths.js');
  if (sampled(candidate)) extra.push('test/rust-regions/coverage.js');
  if (candidate === 'source') extra.push(sourcePath, 'test/rust-regions/source-snapshot.js',
    'test/rust-regions/source-coverage.js');
  if (candidate === 'pairedCalls') extra.push(pairedPath,censusPath,...placementInputs,directWorkerPath,
    'test/rust-regions/paired-call.js','test/rust-regions/paired-body.js','test/rust-regions/call-groups.js',
    'test/rust-regions/branch-check.js','test/rust-regions/word-return.js','test/rust-regions/call-region.js');
  if (candidate === 'registerRestore') extra.push(restorePath,'test/rust-regions/register-restore.js',
    ...placementInputs,directWorkerPath);
  if (candidate === 'registerSave') extra.push(savePath,'test/rust-regions/register-save.js',
    ...placementInputs,directWorkerPath);
  if (analysisWorker(candidate)) extra.push(analysisPath, censusPath);
  if (analysisWorker(candidate) || ['registerSave','registerRestore','pairedCalls'].includes(candidate)) extra.push('test/rust-regions/source-snapshot.js',
    'test/rust-regions/expression-packets.js', 'test/rust-regions/expression-paths.js',
    'test/rust-regions/expressions.js', 'test/rust-regions/live-blocks.js');
  if (pairedPass(candidate)) extra.push(pairedPath, 'test/rust-regions/paired-body.js');
  if (candidate === 'parentInline' || candidate === 'parentFrame') extra.push('test/rust-regions/parent-region.js');
  if (candidate === 'leafInline') extra.push('test/rust-regions/leaf-region.js');
  if (callPasses.includes(candidate)) extra.push(callPath, 'test/rust-regions/call-region.js',
    'test/rust-regions/call-groups.js', 'test/rust-regions/branch-check.js', 'test/rust-regions/word-return.js');
  if (candidate === 'wordReturn') extra.push(wordReturnPath, 'test/rust-regions/word-return.js');
  if (candidate === 'chainStub' || compose) extra.push(...chainInputs);
  if (candidate === 'dispatch') extra.push(...dispatchInputs);
  if (candidate === 'dualDispatch') extra.push(dualEmitter,...dispatchInputs,...publicPairInputs,...gatherInputs,
    ...placementInputs,directWorkerPath,'test/rust-regions/dual-dispatch.mjs','test/rust-regions/dual-evidence.mjs',
    'test/rust-regions/placement-routes.mjs','test/rust-regions/routes.mjs','test/gpr-traffic/emit.js',
    'test/rust-regions/gap-context.mjs');
  if (candidate === 'registerRun') extra.push(...registerRunInputs,...placementInputs,directWorkerPath);
  if (candidate === 'privateReturn') extra.push(...returnInputs,censusPath,...placementInputs,directWorkerPath,
    'compiler/target/wasm32-unknown-unknown/release/examples/word_spans.wasm');
  if (['loadGroup','cumulativeLoad'].includes(candidate)) extra.push(...loadInputs,analysisPath,censusPath,
    ...placementInputs,directWorkerPath,
    'compiler/target/wasm32-unknown-unknown/release/examples/word_spans.wasm');
  const vectors = ['endian','lanes','bias'].includes(candidate);
  if (vectors || ['publicPair','cumulativeLoad','scalar'].includes(candidate)) extra.push(...publicPairInputs);
  if (candidate === 'scalar') extra.push(...scalarInputs,'test/rust-regions/scalar-evidence.mjs',
    'test/rust-regions/gather-study.mjs','test/rust-regions/placement-study.mjs',
    'test/rust-regions/placement-match.mjs','test/rust-regions/placement-factorial.mjs');
  if (vectors) extra.push(...endianInputs,researchWorkerPath,'test/rust-regions/endian-evidence.mjs',
    'test/rust-regions/public-pair-evidence.mjs','test/rust-regions/gather-study.mjs',
    'test/rust-regions/placement-study.mjs','test/rust-regions/placement-match.mjs','test/gpr-traffic/emit.js');
  if (Object.hasOwn(researchCounters, candidate)) extra.push(researchWorkerPath);
  if (vectors || ['gather','dispatch','publicPair','cumulativeLoad','scalar'].includes(candidate)) extra.push(...gatherInputs,...placementInputs,directWorkerPath,
    'test/rust-regions/placement-routes.mjs','test/rust-regions/routes.mjs');
  if (placed) extra.push('test/rust-regions/leaf-region.js');
  if (placed || candidate === 'placement') extra.push(...placementInputs);
  return hash(JSON.stringify([verifyBuild(), ...Array.from(new Set(extra), path => hash(readFileSync(path)))]));
}

function browserReplay({cpus, kind}, paths, pass) {
  const env = {...playbackEnv(process.env, 'continue', ...paths),
    BENCH_SCHEDULER:'1', BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1'};
  if (kind === 'sample') {
    env.BENCH_CPU = '1';
    env.BENCH_RUST_REGIONS = pass;
  } else if (kind !== 'cpp' || analysisWorker(pass)) {
    env.BENCH_RUST_REGIONS = kind === 'rust' ? 'timing' : kind === 'cpp' ? 'control' : 'hits';
    env.BENCH_RUST_PASS = pass;
  }
  return JSON.parse(execFileSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', worker],
    {env, timeout:600000, stdio:['ignore','pipe','inherit']}));
}

// The stress scene leaves about 10 MiB for counters under the real
// queue limit. Keep its dispatch probes and omit arithmetic and memory.
const probeFor = (candidate, scene) => candidate === 'census' && scene === 'D' ? 'flow' : candidate;

async function run(out, inputs, cpus, candidate = 'registers') {
  const schedule = trials(cpus, candidate);
  const sources = fixtures(inputs);
  const identity = () => hash(JSON.stringify([...sources.values()].map(source => source().map(snapshot))));
  const manifest = {cpus, candidate, compilerVersion, siblings:topology(cpus), inputs:identity(),
    build:build(candidate), reports:[]};
  mkdirSync(out, {mode:0o700});
  const validate = comparison(candidate, compilerVersion);
  for (const trial of schedule) {
    const {file, scene, kind} = trial;
    const paths = sources.get(scene)();
    const result = kind === 'native' ?
      await nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus) :
      browserReplay(trial, paths, probeFor(candidate, scene));
    if (identity() !== manifest.inputs || build(candidate) !== manifest.build) throw Error('Replay inputs or build changed');
    const bytes = JSON.stringify({file, inputs:manifest.inputs, build:manifest.build, result});
    save(join(out, file), bytes);
    manifest.reports.push([file, hash(bytes)]);
    const summary = validate(trial, result);
    console.error(manifest.reports.length + '/' + schedule.length, file, JSON.stringify(summary));
  }
  save(join(out, 'suite.json'), JSON.stringify(manifest));
  return check(out, {audio:false});
}

function checkPipeline(kind, stats) {
  if (!Array.isArray(stats.stages) || stats.stages.length !== stages.length ||
      stats.outputBytes >= stats.inputBytes)
    throw Error('Incomplete Rust pipeline');
  let bytes = stats.inputBytes, changed = 0;
  for (const [i, pass] of stages.entries()) {
    const stage = stats.stages[i];
    if (stage?.pass !== pass || stage.fragments !== stats.fragments ||
        stage.inputBytes !== bytes || stage.changed > stats.changed || stage.mode !== undefined)
      throw Error('Broken Rust pipeline sequence');
    checkLowering(kind, {...stage, mode:stats.mode}, pass);
    bytes = stage.outputBytes;
    changed += stage.changed;
  }
  if (bytes !== stats.outputBytes || changed < stats.changed)
    throw Error('Inconsistent Rust pipeline totals');
}

export function checkStageHits(row) {
  const counts = row.rustStages;
  if (!counts || Object.keys(counts).length !== stages.length ||
      !stages.every(pass => Number.isSafeInteger(counts[pass]) && counts[pass] > 0) ||
      !Number.isSafeInteger(row.rustHits) ||
      row.rustHits !== stages.reduce((sum, pass) => sum + counts[pass], 0))
    throw Error('Incomplete Rust stage probes');
}

export function checkLowering(kind, stats, candidate = 'registers') {
  if (kind === 'cpp') {
    if (stats !== undefined) throw Error('Rust ran in the control');
    return;
  }
  const specific = () => {
    if (pairedCallPasses.includes(candidate)) {
      const edits = candidate === 'pairDirect' ? 1 : 2;
      const growth = stats.outputBytes-stats.inputBytes;
      return candidate !== 'pairOriginal' && Object.keys(stats).length === 9 && digest(stats.digest) &&
        stats.changed === edits && stats.blocks === edits && growth > 4*edits && growth <= 65540*edits;
    }
    if (['registerSave','registerRestore'].includes(candidate)) {
      const growth = stats.outputBytes-stats.inputBytes;
      return Object.keys(stats).length === 9 && digest(stats.digest) && stats.changed === 1 &&
        stats.blocks === 1 && growth > 0 && growth <= 32768;
    }
    if (analysisWorker(candidate)) {
      if (candidate === 'parentInline' || candidate === 'parentFrame') {
        const growth = stats.outputBytes-stats.inputBytes;
        return Object.keys(stats).length === 9 && digest(stats.digest) && stats.changed === 1 &&
          stats.blocks === 1 && growth > 4 && growth <= 4100;
      }
      if (candidate === 'leafInline') {
        const added = stats.outputBytes - stats.inputBytes;
        return Object.keys(stats).length === 9 && digest(stats.digest) && stats.changed === 1 &&
          Number.isSafeInteger(stats.blocks) && stats.blocks > 0 && stats.blocks <= 64 &&
          added === 66*stats.blocks;
      }
      const call = ['callMaterialized','callLive','callReuse','parentLive'].includes(candidate);
      if (candidate === 'wordReturn' || call) {
        return Object.keys(stats).length === 12 && digest(stats.digest) &&
          (call ? stats.changed === 1 && stats.blocks === 4 : stats.blocks === 2 * stats.changed) &&
          [stats.publicBytes, stats.privateBytes, stats.replacedBytes].every(n =>
            Number.isSafeInteger(n) && n > 0) &&
          stats.privateBytes === stats.replacedBytes && stats.privateBytes <= stats.inputBytes &&
          stats.publicBytes <= (call ? 4096 : 1024) * stats.changed && stats.outputBytes === stats.inputBytes + stats.publicBytes;
      }
      if (pairedPass(candidate)) {
        const growth = stats.outputBytes - stats.inputBytes;
        const bridge = candidate === 'pairedBridge';
        const split = candidate === 'pairedSplit' || bridge;
        if (bridge && (stats.publicBytes !== stats.replacedBytes || stats.privateBytes !== 10 * stats.changed))
          return false;
        if (split && (![stats.publicBytes, stats.privateBytes, stats.replacedBytes].every(n =>
            Number.isSafeInteger(n) && n > 0) || (!bridge && stats.privateBytes <= stats.replacedBytes) ||
            stats.replacedBytes > stats.inputBytes ||
            growth !== stats.publicBytes + stats.privateBytes - stats.replacedBytes)) return false;
        return Object.keys(stats).length === (split ? 13 : 10) && digest(stats.digest) &&
          stats.blocks === stats.changed && Number.isSafeInteger(stats.large) &&
          stats.large >= 1 && stats.large <= stats.changed &&
          growth > 0 && growth <= 65536 * stats.changed;
      }
      const paths = candidate === 'blockPaths';
      const source = paths || candidate === 'blockSource';
      const batch = candidate !== 'blocks';
      if (paths && (!Number.isSafeInteger(stats.pairs) || stats.pairs < 1 ||
          stats.pairs > stats.blocks - stats.changed)) return false;
      if (source && (!Number.isSafeInteger(stats.extended) || stats.extended < 1 ||
          stats.extended > stats.blocks)) return false;
      if (batch && (!Number.isSafeInteger(stats.calls) || stats.calls < stats.changed ||
          stats.calls > stats.fragments || !Number.isSafeInteger(stats.candidates) ||
          stats.candidates < stats.calls || stats.candidates < stats.blocks ||
          stats.candidates > 64 * stats.calls)) return false;
      const verify = batch && kind === 'hits';
      if (stats.matched !== (verify ? stats.calls : undefined)) return false;
      const fields = 9 + (batch ? 2 : 0) + Number(verify) + Number(source) + Number(paths);
      // Inlining can grow a fragment. Each new edit still fits 4 KiB.
      const limit = stats.inputBytes + (paths ? 4096 * stats.blocks : 0);
      return Number.isSafeInteger(stats.blocks) && stats.blocks >= stats.changed &&
        stats.blocks <= 64 * stats.changed && stats.outputBytes < limit &&
        digest(stats.digest) && Object.keys(stats).length === fields;
    }
    const other = stats.removedLoads + stats.foldedAdds;
    const saved = stats.inputBytes - stats.outputBytes;
    const key = counters[candidate];
    if (candidate !== 'repeat' && stats.carried !== undefined) return false;
    if (!isPipeline(candidate) && stats.stages !== undefined) return false;
    if (Object.values(counters).some(k => k !== key && stats[k] !== undefined)) return false;
    if (candidate === 'batch' && kind === 'hits') {
      if (stats.matched !== stats.fragments) return false;
    } else if (stats.matched !== undefined) return false;
    if (isPipeline(candidate)) {
      checkPipeline(kind, stats);
      return stats.removedLoads === undefined && stats.foldedAdds === undefined;
    }
    if (candidate === 'registers')
      return saved >= 7 * stats.removedLoads + 3 * stats.foldedAdds &&
        stats.removedLoads > 0 && stats.foldedAdds > 0 && other >= stats.changed;
    if (other !== 0 || !Number.isSafeInteger(stats[key]) || stats[key] < stats.changed) return false;
    if (candidate === 'forward') return validForwardGrowth(-saved, stats.changed, stats.forwarded);
    if (candidate === 'word') return validWordSize(saved, stats.words);
    if (candidate === 'edge') return validEdgeSize(saved, stats.edges, stats.changed);
    if (candidate === 'deferred')
      return saved === 5 * stats.deferred && stats.deferred <= 63 * stats.changed;
    if (candidate === 'cycle') return validCycleGrowth(-saved, stats.changed, stats.cycles);
    if (candidate === 'escape') return validEscapeGrowth(-saved, stats.changed, stats.escapes);
    if (candidate === 'swap') return validSwapSize(saved, stats.swaps, stats.changed);
    if (candidate === 'repeat') return validRepeatGrowth(-saved, stats.changed, stats.repeats, stats.carried);
    if (candidate === 'tables' && !validTableSize(stats.tables, stats.changed)) return false;
    return saved >= stats[key] * (candidate === 'branches' ? 6 : 1);
  };
  const fields = ['fragments','changed','refused','inputBytes','outputBytes'];
  if (timingPasses.includes(candidate) || Object.hasOwn(researchCounters, candidate))
    fields.push('removedLoads','foldedAdds');
  if ((!candidates.includes(candidate) && !['registerSave','registerRestore'].includes(candidate) && !pairedCallPasses.includes(candidate)) || (stats?.pass ?? 'registers') !== candidate ||
      !['hits','rust'].includes(kind) || stats?.mode !== (kind === 'hits' ? 'hits' : 'timing') ||
      !fields.every(k => Number.isSafeInteger(stats[k]) && stats[k] >= 0) ||
      stats.changed + stats.refused !== stats.fragments || stats.changed === 0 ||
      stats.inputBytes === 0 || stats.outputBytes === 0 || !specific())
    throw Error('Missing Rust lowering evidence');
}

// A plan digest alone cannot distinguish the same entries grouped into
// different original fragments. Compare the ordered pre-edit work too.
export function checkBlockInputs(prepared, prior) {
  const inputs = prepared.blockInputs;
  if (!inputs || Object.keys(inputs).length !== 5 || !digest(inputs.digest) ||
      !['groups','captured','fragments','bytes'].every(k => Number.isSafeInteger(inputs[k]) &&
        inputs[k] > 0 && (!prior || inputs[k] === prior[k])) ||
      inputs.captured > inputs.fragments || inputs.groups !== prepared.modules ||
      (prior && prior.digest !== inputs.digest) ||
      (prepared.rust && (prepared.rust.inputBytes !== inputs.bytes ||
        prepared.rust.fragments !== inputs.fragments || prepared.rust.changed > inputs.captured ||
        prepared.rust.calls > inputs.captured)))
    throw Error('Mismatched original block inputs');
}

// Each probe adds two i32.consts and a load/add/store, at least 13
// bytes even at the smallest memory offset. Compare identical edits.
export function checkBlockProbes(hits, timed, blocks) {
  if (![hits, timed, blocks].every(n => Number.isSafeInteger(n) && n > 0) ||
      hits - timed < 13 * blocks) throw Error('Missing installed block probes');
}

// The extra block and branch counters run only in the untimed arm.
// Require that they cover precisely the edits compared against timing.
export function checkSelection(row) {
  const {rust, blockSelection} = row.preparation.prepared;
  if (!blockSelection || !rust ||
      ['fragments', 'inputBytes', 'changed', 'blocks'].some(k => blockSelection[k] !== rust[k]))
    throw Error('Selection and compiler disagree');
  checkCensus(row, 'sourceSelection', blockSelection);
}

export function checkInlined(row) {
  // Each guarded expression can enter its optional successor only once.
  if (!Number.isSafeInteger(row.rustInlined) || row.rustInlined <= 0 ||
      !Number.isSafeInteger(row.rustHits) || row.rustInlined > row.rustHits - row.rustInlined)
    throw Error('Invalid inlined expression visits');
}

function comparison(candidate, version) {
  const references = new Map(), edits = new Map(), record = replayHistory();
  const compare = {hits:hostComparison(), cpp:hostComparison(), rust:hostComparison(), sample:hostComparison()};
  let browser, adapter;
  return (trial, row) => {
    const {kind, scene} = trial;
    record(row,kind === 'native');
    const ref = references.get(scene) ?? {};
    const native = kind === 'native';
    if (pairedPass(candidate) && kind === 'hits') checkPairedHits(row);
    else if (row.rustPaired !== undefined) throw Error('Unexpected paired counts');
    if (candidate === 'wordReturn' && kind === 'hits') checkWordHits(row);
    else if (row.rustWord !== undefined) throw Error('Unexpected word return counts');
    if (candidate === 'blockPaths' && kind === 'hits') checkInlined(row);
    else if (row.rustInlined !== undefined) throw Error('Unexpected inlined visits');
    if (isPipeline(candidate) && kind === 'hits') checkStageHits(row);
    else if (row.rustStages !== undefined) throw Error('Unexpected Rust stage probes');
    const g = native ? nativeGuest(row, trial) : row.guest;
    if (ref.guest) compareGuest(ref.guest, g);
    else ref.guest = g;
    references.set(scene, ref);
    if (native) {
      adapter ??= row.data.adapter;
      if (!adapter || row.data.adapter !== adapter) throw Error('Changed native GPU');
    } else {
      browser ??= row.browser;
      if (browser !== row.browser) throw Error('Changed Chromium version');
      compare[kind](trial, row, {rustHits:kind === 'hits', sampled:kind === 'sample'});
      const p = row.preparation.prepared;
      if (candidate === 'cycle' && !digest(row.gpu?.adapterDigest))
        throw Error('Missing replay adapter identity');
      if (analysisWorker(candidate)) {
        if (version !== compilerVersion) throw Error('Missing block compiler identity');
        checkBlockInputs(p, ref.plan?.blockInputs);
      } else if (p.blockInputs !== undefined) throw Error('Unexpected analysis worker');
      // Old ledgers predate this measurement and must remain replayable.
      if (candidate === 'cycle' || version !== undefined || p.regionCompiler !== undefined) {
        if (version !== compilerVersion) throw Error('Unknown compiler ledger');
        checkCompiler(p.regionCompiler);
        if (p.rustSource) {
          const id = p.rustSource.identity;
          checkCompiler({version:id.compilerVersion, mask:id.codegenMask, layout:id.layout});
        }
      }
      const census = censusPass(candidate) && kind === 'hits';
      const paths = candidate === 'blockSource' && kind === 'hits';
      if (paths) checkSelection(row);
      else if (p.blockSelection !== undefined) throw Error('Unexpected block selection probe');
      if (census) checkCensus(row, probeFor(candidate, scene));
      else {
        if (kind === 'sample') {
          if (p.rust !== undefined) throw Error('Compiler changed during coverage measurement');
        } else checkLowering(kind, p.rust, candidate);
        if (!paths && row.rustCensus !== undefined) throw Error('Unexpected execution counters');
      }
      if (!digest(p.planDigest) || (ref.plan && ['planDigest','entries','total','compiled','modules','deferred']
        .some(k => ref.plan[k] !== p[k]))) throw Error('Changed plan membership');
      ref.plan ??= p;
      ref[kind] = p.codeBytes;
      if ((kind === 'sample' && candidate === 'source') !== (p.rustSource !== undefined))
        throw Error('Wrong PowerPC source diagnostic');
      if (sampled(candidate)) {
        if (ref.plan.codeBytes !== p.codeBytes) throw Error('Coverage changed installed code size');
        if (kind === 'sample') return candidate === 'source' ? sourceSummary(g.thread, p) : coverageSummary(g.thread);
      }
      if (censusPass(candidate) && ref.cpp && ref.hits && ref.cpp >= ref.hits)
        throw Error('Missing installed instrumentation');
      if (census) return {counts:row.rustCensus, ...p.rust};
      if (candidate === 'cycle' && kind === 'rust') {
        checkBlockProbes(ref.hits, ref.rust, p.rust.cycles);
        ref.growth = p.rust.outputBytes - p.rust.inputBytes;
      }
      if (analysisWorker(candidate) && !diagnostic(candidate) && kind === 'rust')
        checkBlockProbes(ref.hits, ref.rust, candidate === 'wordReturn' ? 3 * p.rust.changed :
          pairedPass(candidate) ? 4 * p.rust.blocks :
          p.rust.blocks + (p.rust.pairs ?? 0));
      if (ref.cpp && ref.rust && candidate !== 'blockPaths') {
        if (candidate === 'cycle') {
          if (ref.rust - ref.cpp < ref.growth) throw Error('Incomplete installed cycle growth');
        } else if (['forward','repeat','escape','wordReturn'].includes(candidate) || pairedPass(candidate)) {
          if (ref.cpp >= ref.rust) throw Error('Missing installed code growth');
        } else if (ref.cpp <= ref.rust) throw Error('Missing installed code reduction');
      }
      if (p.rust) {
        const {mode, matched, ...stats} = p.rust;
        const id = JSON.stringify(stats);
        if (edits.has(scene) && edits.get(scene) !== id) throw Error('Changed Rust edits');
        edits.set(scene, id);
      }
      if (kind === 'hits') return {visits:paths ? row.rustCensus.emitted : row.rustHits,
        ...(pairedPass(candidate) && {outcomes:row.rustPaired}),
        ...(candidate === 'wordReturn' && {outcomes:row.rustWord}),
        ...(candidate === 'blockPaths' && {inline:row.rustInlined}),
        ...(paths && {counts:row.rustCensus}),
        ...(isPipeline(candidate) && {stageHits:row.rustStages}), ...p.rust};
    }
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    if (!(cpu > 0 && cpu <= g.wallMs + 1) || !(g.guestSeconds > 0)) throw Error('Invalid CPU clock');
    return {cpu:cpu / g.guestSeconds, speed:g.guestSeconds * 1000 / g.wallMs,
      fresh:g.newPresents, p99:g.fieldP99Ms, slow:g.slowFields, ...(!native && {
        code:row.preparation.prepared.codeBytes, prep:row.preparation.prepared.ms,
        gaps:row.profile.audio.gapsOver1Ms, uncovered:row.profile.audio.uncoveredMs,
        worst:row.profile.audio.worstGapMs, drops:row.gpu.dropped})};
  };
}

export function check(out, {audio = true} = {}) {
  const {cpus, candidate = 'registers', compilerVersion:version, siblings, inputs, build, reports} =
    JSON.parse(readFileSync(join(out, 'suite.json')));
  checkCores(cpus, siblings);
  const schedule = trials(cpus, candidate);
  if (!digest(inputs) || !digest(build) || !Array.isArray(reports) ||
      reports.length !== schedule.length || readdirSync(out).length !== reports.length + 1)
    throw Error('Incomplete Rust comparison');
  const validate = comparison(candidate, version), groups = new Map();
  for (const [i, trial] of schedule.entries()) {
    const {scene, pass, file, kind} = trial;
    const [name, expected] = reports[i];
    if (name !== file) throw Error('Changed trial order');
    const bytes = readFileSync(join(out, file));
    if (hash(bytes) !== expected) throw Error('Changed replay');
    const report = JSON.parse(bytes);
    if (report.file !== file || report.inputs !== inputs || report.build !== build)
      throw Error('Mismatched replay identity');
    const key = scene + pass;
    const group = groups.get(key) ?? {scene, pass};
    group[kind] = validate(trial, report.result);
    // The original ledger records whole-capture audio. For scoring, split
    // the independently validated continuity windows from these same bytes.
    if (audio && (kind === 'cpp' || kind === 'rust')) {
      const {warmup, gameplay} = report.result.profile.continuity;
      group[kind].warmupAudioMs = warmup.uncoveredMs;
      group[kind].gameplayAudioMs = gameplay.uncoveredMs;
    }
    groups.set(key, group);
  }
  if (sampled(candidate)) return [...groups.values()].map(({scene, sample}) => ({scene, ...sample}));
  if (censusPass(candidate)) return [...groups.values()].map(({scene, hits}) => ({scene, ...hits}));
  return [...groups.values()].map(row => ({...row, cppRatio:row.cpp.cpu / row.native.cpu,
    rustRatio:row.rust.cpu / row.native.cpu, cpuChangePercent:100 * (row.rust.cpu / row.cpp.cpu - 1)}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, out, ...args] = process.argv.slice(2);
  if (cmd === 'run' && out && [2,3].includes(args.length))
    console.log(JSON.stringify(await withMeasurement(() => run(out, ...args))));
  else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(check(out, {audio:false})));
  else if (cmd === 'score' && out && !args.length) console.log(JSON.stringify(score(check(out)), null, 2));
  else throw Error('Use run OUT INPUTS FOUR_CPUS [' + candidates.join('|') +
    '|census|words|loops|effects|calls|carry|expressions|compares|selection|sourceSelection|coverage|source], check OUT or score OUT');
}
