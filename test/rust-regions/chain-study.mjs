// SPDX-License-Identifier: GPL-2.0-or-later
// One separate probe per scene. Every timed arm starts a fresh process.
// Keep the ledger private. The public summary contains measurements only.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {checkCores, nativeGuest, nativeReplay, topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {build, checkCompiler} from './gameplay.mjs';
import {score} from './score.mjs';

const candidate = 'chainStub';
const worker = 'emulatorjs-worker';
const modes = {A:'control', B:'timing', P:'hits'};
const orders = {pilot:'ABN', reverse:'NBA', repeat:'BAN'};
const cadences = new Map(playbackScenes);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const count = n => Number.isSafeInteger(n) && n >= 0;
const save = (path, bytes) => writeFileSync(path, bytes, {mode:0o600, flag:'wx'});

function scenes(selection) {
  if (selection === 'all') return [...'DABEC'];
  if (typeof selection !== 'string' || !/^[A-E]{1,5}$/.test(selection) ||
      new Set(selection).size !== selection.length) throw Error('Invalid chain scenes');
  return [...selection];
}

export function schedule(cpus, selection, plan = 'pilot') {
  parseCpus(cpus, 4);
  if (!Object.hasOwn(orders,plan)) throw Error('Invalid chain schedule');
  const order = [...orders[plan]];
  return scenes(selection).flatMap(scene =>
    [['P',...order],order.toReversed()].flatMap((ids,i) => ids.map(id => ({
      scene, cadence:cadences.get(scene), pass:i+1, cpus, id, arm:'continue', refill:'normal',
      target:id === 'N' ? 'desktop' : worker, file:[scene,i+1,id].join('-') + '.json'
    }))));
}

function execute({id,cpus}, paths) {
  if (id === 'N') return nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus);
  const env = {...playbackEnv(process.env, 'continue', ...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_RUST_REGIONS:modes[id], BENCH_RUST_PASS:candidate};
  return JSON.parse(execFileSync('taskset', ['-c',cpus,process.execPath,'test/benchmark.mjs',worker],
    {env,timeout:600000,stdio:['ignore','pipe','pipe']}));
}

// One outcome per stub lookup. A miss is a positive handle returned by
// the delegated lookup. Refusals also include exhausted budgets.
export function checkHits({rustChain, rustHits}) {
  const counts = chainCounts(rustChain);
  if (counts.hit !== rustHits) throw Error('Invalid chain probes');
  return counts;
}

export function chainCounts(rustChain) {
  const {hit,miss,refused} = rustChain ?? {};
  if (!rustChain || Object.keys(rustChain).length !== 3 ||
      ![hit,miss,refused,hit+miss+refused].every(count) || !hit)
    throw Error('Invalid chain probes');
  const attempts = hit + miss + refused;
  return {hit,miss,refused,attempts,inlinePercent:100*hit/attempts,
    successPercent:100*(hit+miss)/attempts};
}

// chain_stub.rs emits 391 bytes in timing mode in place of the original
// 22. The body length gains one byte. The code section length can gain
// one more. Two atomic markers add 22..30 bytes depending on their ULEBs.
export function validGrowth(id,{modules,added}) {
  if (id === 'A') return added === 0;
  const base = 391 - 22 + 1;
  const min = base + (id === 'P' ? 22 : 0);
  const max = base + (id === 'P' ? 30 : 0) + 1;
  return added >= modules*min && added <= modules*max;
}

// Subtract only the common exit stub growth. Require identical original
// module and queue metadata lengths across the three assemblies.
export function chainEvidence() {
  const plans = new Map();
  let core, helper;
  return ({scene,id}, p, row) => {
    const s = p.chainStub;
    if (!Object.hasOwn(modes,id) || s?.mode !== modes[id] || Object.keys(s).length !== 7 ||
        ![s.core,s.helper,s.stub,p.planDigest].every(digest) ||
        ![s.modules,s.bytes,s.added,p.bytes].every(count) || s.modules < 1 ||
        s.modules !== p.modules || s.bytes !== p.codeBytes || p.bytes <= s.bytes ||
        s.added >= s.bytes || !validGrowth(id,s) ||
        ['rust','rustSource','study','outline','blockInputs','blockSelection','call'].some(k => k in p))
      throw Error('Invalid chain assembly');
    if (core && (core !== s.core || helper !== s.helper)) throw Error('Different chain identity');
    const signature = [p.planDigest, p.entries, p.modules, p.compiled, p.total, p.deferred,
      p.bytes-s.added, p.codeBytes-s.added];
    const prior = plans.get(scene);
    if (prior && !same(prior.signature,signature)) throw Error('Changed chain plan');
    const installed = prior?.installed ?? new Map();
    // CHAIN import indices depend on module membership, so the ordered
    // stub digest is comparable only within this scene and arm.
    if (installed.has(id) ? !same(installed.get(id),s) :
        [...installed.values()].some(other => s.stub === other.stub))
      throw Error('Different installed chain stub');
    if (id !== 'P' && !installed.has('P')) throw Error('Missing prior chain probe');
    if (id !== 'P' && ('rustChain' in row || 'rustHits' in row)) throw Error('Timed chain counters');
    const counts = id === 'P' ? checkHits(row) : undefined;
    core ??= s.core;
    helper ??= s.helper;
    installed.set(id,s);
    plans.set(scene,{signature,installed});
    return counts;
  };
}

function comparison() {
  const compare = {A:hostComparison(), B:hostComparison(), P:hostComparison()};
  const guests = new Map(), seen = new Set(), verify = chainEvidence();
  let browser, adapter;
  return (trial,row) => {
    const {scene,id,pass} = trial;
    const fingerprint = hash(JSON.stringify(row));
    if (seen.has(fingerprint)) throw Error('Duplicate chain replay');
    seen.add(fingerprint);
    const native = id === 'N';
    const g = native ? nativeGuest(row,trial) : row.guest;
    if (!guests.has(scene)) guests.set(scene,g);
    compareGuest(guests.get(scene),g);
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    if (!(cpu > 0 && cpu <= g.wallMs+1 && g.guestSeconds > 0) ||
        'outlineCounts' in row || 'privateExits' in row ||
        Object.keys(row).some(k => k.startsWith('rust') && (id !== 'P' || !['rustChain','rustHits'].includes(k))))
      throw Error('Invalid chain replay clock or counters');
    const stats = {scene,id,pass,cpu:cpu/g.guestSeconds,guestSeconds:g.guestSeconds,
      wallMs:g.wallMs,speed:1000*g.guestSeconds/g.wallMs,fresh:g.newPresents,
      p99:g.fieldP99Ms,slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      if (adapter !== row.data.adapter) throw Error('Changed native GPU');
      return stats;
    }
    browser ??= row.browser;
    if (row.browser !== browser || g.thread.all.cpuProfile !== undefined)
      throw Error('Changed browser or CPU sampler');
    compare[id](trial,row,{rustHits:id === 'P'});
    const p = row.preparation.prepared;
    checkCompiler(p.regionCompiler);
    const counts = verify(trial,p,row);
    if (id === 'P') return {scene,id,pass,counts};
    const {gameplay,warmup} = row.profile.continuity;
    const costs = {modules:p.modules,entries:p.entries,code:p.codeBytes,bytes:p.bytes,
      added:p.chainStub.added,prep:p.ms,installMs:g.regions.installMs,runtimeCompiles:g.compiles,
      runtimeCompileMs:g.compileMs,maxMs:g.fieldMaxMs,drops:row.gpu.dropped,
      uncovered:row.profile.audio.uncoveredMs,warmupAudioMs:warmup.uncoveredMs,
      gameplayAudioMs:gameplay.uncoveredMs,rendererCpuSeconds:row.profile.browser.rendererCpu,
      startupBackingMiB:row.startupBackingMiB};
    if (Object.values(costs).some(n => !Number.isFinite(n) || n < 0))
      throw Error('Missing chain timing costs');
    return {...stats,...costs};
  };
}

// CPU is emulation-thread milliseconds per guest second. Pair each
// browser observation with its own order's native observation first.
export function scoreChain(rows, selection, plan = 'pilot') {
  const selected = scenes(selection);
  if (!Object.hasOwn(orders,plan) || rows.length !== selected.length*7)
    throw Error('Incomplete chain orders');
  const results = selected.map((scene,i) => {
    const group = rows.slice(7*i,7*i+7);
    const ids = 'P' + orders[plan] + [...orders[plan]].reverse().join('');
    if (group.some((r,j) => r.scene !== scene || r.id !== ids[j] || r.pass !== (j<4 ? 1 : 2)) ||
        !group[0].counts || group.slice(1).some(r => !Number.isFinite(r.cpu) || r.cpu <= 0))
      throw Error('Invalid chain order');
    const pairs = [1,2].map(pass => {
      const order = group.slice(1).filter(r => r.pass === pass);
      const {A:cpp,B:rust,N:native} = Object.fromEntries(order.map(r => [r.id,r]));
      return {scene,pass,order:order.map(r => r.id).join(''),cpp,rust,native,
        cppRatio:cpp.cpu/native.cpu,rustRatio:rust.cpu/native.cpu,
        delta:rust.cpu-cpp.cpu,cpuChangePercent:100*(rust.cpu/cpp.cpu-1)};
    });
    const [a,b] = pairs;
    return {scene,probe:group[0].counts,orders:pairs,
      meanRatio:{cpp:(a.cppRatio+b.cppRatio)/2,rust:(a.rustRatio+b.rustRatio)/2},
      meanDelta:(a.delta+b.delta)/2,orderInteraction:b.delta-a.delta,
      sameFresh:pairs.every(r => r.cpp.fresh === r.rust.fresh)};
  });
  return {plan,scenes:results,...(selected.length === cadences.size &&
    {campaign:score(results.flatMap(r => r.orders))})};
}

function record(manifest,trial,result) {
  const {plan,selection,cpus,siblings,inputs,build} = manifest;
  return {plan,selection,cpus,siblings,inputs,build,file:trial.file,scene:trial.scene,id:trial.id,result};
}

export function readRecord(manifest,trial,index,bytes) {
  const row = JSON.parse(bytes);
  if (!same(manifest.reports[index],[trial.file,hash(bytes)]) ||
      !same(row,record(manifest,trial,row.result))) throw Error('Changed chain replay');
  return row.result;
}

class StudyError extends Error {
  constructor(trial,stage,cause) {
    super('Chain study failed at ' + trial.file + ' during ' + stage,{cause});
  }
}

export function checkStudy(out) {
  const manifest = JSON.parse(readFileSync(join(out,'suite.json')));
  const {cpus,siblings,selection,plan,inputs,build,reports} = manifest;
  const trials = schedule(cpus,selection,plan);
  checkCores(cpus,siblings);
  if (!plan || !digest(inputs) || !digest(build) || !Array.isArray(reports) ||
      reports.length !== trials.length || readdirSync(out).length !== trials.length + 1)
    throw Error('Incomplete chain ledger');
  const verify = comparison();
  const rows = trials.map((trial,i) => {
    try {
      return verify(trial,readRecord(manifest,trial,i,readFileSync(join(out,trial.file))));
    } catch (error) {
      throw new StudyError(trial,'ledger validation',error);
    }
  });
  return scoreChain(rows,selection,plan);
}

async function run(out,inputs,cpus,selection,plan = 'pilot') {
  if (process.env.DOLPHIN_LINUX_GPU !== '1') throw Error('Expected hardware GPU');
  const trials = schedule(cpus,selection,plan), sources = fixtures(inputs);
  const identity = () => hash(JSON.stringify(scenes(selection).map(scene =>
    [scene,...sources.get(scene)().map(snapshot)])));
  const manifest = {plan,selection,cpus,siblings:topology(cpus),inputs:identity(),
    build:build(candidate),reports:[]};
  const verify = comparison();
  mkdirSync(out,{mode:0o700});
  for (const trial of trials) {
    let result, summary, stage = 'execution';
    try {
      result = await execute(trial,sources.get(trial.scene)());
      stage = 'build and input verification';
      if (identity() !== manifest.inputs || build(candidate) !== manifest.build)
        throw Error('Changed chain replay inputs');
      stage = 'result validation';
      summary = verify(trial,result);
    } catch (error) {
      if (trial.id === 'N' && stage === 'execution' && /^Native Dolphin stopped \(exit /.test(error.message))
        console.error(error.message);
      throw new StudyError(trial,stage,error);
    }
    const bytes = JSON.stringify(record(manifest,trial,result));
    save(join(out,trial.file),bytes);
    manifest.reports.push([trial.file,hash(bytes)]);
    console.error(manifest.reports.length + '/' + trials.length,trial.file,JSON.stringify(summary));
  }
  save(join(out,'suite.json'),JSON.stringify(manifest));
  return checkStudy(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,out,...args] = process.argv.slice(2);
  try {
    if (cmd === 'run' && out && [3,4].includes(args.length))
      console.log(JSON.stringify(await run(out,...args)));
    else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(checkStudy(out)));
    else throw Error('Invalid command');
  } catch (error) {
    console.error(error instanceof StudyError ? error.message :
      'Chain study failed. Expected run NEW_DIR INPUTS CPUS SCENES [reverse|repeat] or check DIR');
    process.exitCode = 1;
  }
}
