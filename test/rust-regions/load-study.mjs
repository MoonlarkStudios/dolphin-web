// SPDX-License-Identifier: GPL-2.0-or-later
// Scene D admission. Only separately launched, unmarked orders
// can be scored. Keep recipes, checkpoints and raw reports private.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {loadSelection} from '../desktop/machine/load-selection.mjs';
import {NativeReplayError,topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {withMeasurement} from '../measurement.mjs';
import {fixtures,playbackEnv,snapshot} from '../playback-suite.mjs';
import {build,checkCompiler} from './gameplay.mjs';
import {cumulativeLoadEnvironment} from './gather-study.mjs';
import {loadRecipe} from './load-replay.mjs';
import {ledger,placementReference} from './placement-study.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {publicPairCounts} from './public-pair-evidence.mjs';
import {selectPublicPair} from './public-pair-selection.mjs';
import {cumulativeLoadEvidence} from './cumulative-load-evidence.mjs';
import {returnRecipe} from './private-return-module.mjs';
import {returnDifference} from './return-counters.js';
import {returnOrders,returnSchedule} from './return-orders.mjs';

const fingerprint = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function check(ok,stage) {
  if (!ok) throw Error('Load study failed at '+stage);
}

export function loadCounts(counters) {
  check(Array.isArray(counters) && counters.length === 12 && Array.from(counters).every(count) &&
    count(counters[0]+counters[6]),'counts');
  return [0,6].map(offset => {
    const [starts,fast,completed,fallback,helpers,suffix] = counters.slice(offset);
    check(fast+fallback === starts && completed === fast && suffix === starts &&
      count(3*starts) && helpers >= fallback && helpers <= 3*fallback,'paths');
    return {starts,fast,completedLoads:3*completed,fallback,helpers,suffix};
  });
}

// The offline assembler measured the complete growth before markers,
// including relocation records and length encodings. These two bodies
// remained within their existing length encodings with maximum-size marks.
export function loadInstallation({bytes,candidate,marked,sites,emission},receipt) {
  check(count(bytes) && bytes > 0 && count(candidate) && candidate > bytes &&
    count(marked) && marked-candidate === 16*21 &&
    digest(emission) && Array.isArray(sites) && sites.length === 2 &&
    Array.from(sites).every(s => s?.loads === 3 && s.markers === 8*21 && count(s.added) && s.added > 0),'control');
  const added = sites[0].added+sites[1].added;
  check(receipt?.mode === 'probe' && Object.keys(receipt).length === 4 &&
    receipt.emission === emission && receipt.added === added &&
    candidate-bytes === added+8 && count(receipt.markers) &&
    receipt.markers >= 16*13 && receipt.markers <= 16*21 && !(receipt.markers%2),'markers');
  return candidate-bytes+receipt.markers;
}

// Only the literal-load sibling in this frozen ten-owner module is in
// scope. The four markers have fixed-width addresses across allocations.
function checkModules(proof) {
  const sizes = {cpp:88915,original:86688,copy:87067,budget:87148,marked:87232};
  const names = Object.keys(sizes);
  check(proof && Object.keys(proof).length === names.length &&
    names.every(k => proof[k]?.bytes === sizes[k] && digest(proof[k].digest) &&
      Object.keys(proof[k]).length === 2) &&
    new Set(names.map(k => proof[k].digest)).size === names.length,'modules');
}

export function returnInstallation(proof,receipt) {
  checkModules(proof);
  check(same(receipt,{mode:'probe',proof}),'receipt');
  return proof.marked.bytes-proof.original.bytes;
}

export function returnCounts(counters) {
  const [attempts,capped,accepted,ordinary] = returnDifference([0,0,0,0],counters);
  check(attempts > 0,'attempts');
  return {attempts,capped,accepted,ordinary,acceptedPercent:100*accepted/attempts};
}

export function checkProbeInstallation(p,r) {
  // The optimizer reports refusals on preparation. The worker publishes
  // queue and mapping statistics, without those optimizer counters.
  check(r.installed === p.modules && r.mapped === p.entries && r.bytes === p.codeBytes &&
    ['declined','invalid','stale'].every(k => p[k] === 0 && (!(k in r) || r[k] === 0)),'live');
}

// Both marked compiler paths must execute in the same visit. Only starts
// contribute to the visit count, never helpers or completions as well.
export function cumulativeCounts({rustLoads,rustPairCalls,rustHits}) {
  const groups = loadCounts(rustLoads);
  const starts = groups[0].starts+groups[1].starts;
  check(groups.every(g => g.fast > 0) && count(rustHits) && rustHits > starts,'joint execution');
  const pair = publicPairCounts(rustPairCalls,rustHits-starts);
  return {groups,pair};
}

function validate({reference,profile,proof},row,kind) {
  const {config,study} = reference;
  const cumulative = kind === 'cumulative';
  const trial = study.trials.find(t => t.id === 'D' && t.scene === 'D');
  const {guest,preparation:{prepared:p}} = row;
  checkCompiler(p.regionCompiler);
  check(row.browser === config.browser && row.speedPercent === null && !guest.thread.all.cpuProfile,'mode');
  hostComparison()(trial,row,{rustHits:true,cumulativeLoad:cumulative ? 'probe' : undefined});
  for (const [i,t] of study.trials.entries()) {
    if (t.id === 'D' && t.scene === 'D') compareGuest(study.prior[i].guest,guest);
  }
  const growth = kind === 'returns' ? returnInstallation(proof,p.privateReturn) : loadInstallation(proof,p.loadGroup);
  checkProbeInstallation(p,guest.regions);
  if (cumulative) {
    check(digest(row.gpu?.adapterDigest),'adapter');
    cumulativeLoadEvidence(reference,proof,row,profile.publicPair);
    return {scene:'D',loadGrowth:growth,...cumulativeCounts(row)};
  }
  verifyPlacement({...config,apply:true},{...p.placement,planDigest:p.planDigest},
    {...p,codeBytes:p.codeBytes-growth,bytes:p.bytes-growth});
  return kind === 'returns' ? {scene:'D',growth,returns:returnCounts(row.rustReturns)} :
    {scene:'D',growth,groups:loadCounts(row.rustLoads)};
}

function runJson(program,args,env) {
  return JSON.parse(execFileSync(program,args,{env,timeout:600000,maxBuffer:16<<20,
    stdio:['ignore','pipe','pipe']}));
}

// Each validated replay commits to its code.json. Reject aliases and
// copies, including copies with different paths or JSON formatting.
export function captureIdentity(dir,repeat,original,multi) {
  const read = (d,host) => JSON.parse(readFileSync(join(d,'D-'+host,'replay.json')));
  check(realpathSync(dir) !== realpathSync(repeat),'repeat');
  const captures = [dir,repeat].map(d => [read(d,'browser'),read(d,'transfer')]);
  for (const [i,first] of captures[0].entries()) {
    const second = captures[1][i];
    check(digest(first.code) && digest(second.code) && first.code !== second.code,'repeat');
  }
  return fingerprint([captures,read(original,'browser'),read(multi,'multi')]);
}

function selection(dir,reference,kind,original,multi) {
  const selected = loadSelection([dir,original,multi],reference);
  if (kind === 'returns') return {privateReturn:returnRecipe(selected)};
  const loadGroup = loadRecipe(selected);
  if (kind !== 'cumulative') return {loadGroup};
  const {recipe:publicPair,target} = selectPublicPair(dir,'D',reference);
  // Pair and loads must be in different assembly units, including any
  // alternate entry belonging to an unsampled neighbor.
  check(!selected.group.some(b => b.entries.includes(publicPair.entry) ||
    b.name.slice(0,9) === target.name.slice(0,9)),'module overlap');
  return {loadGroup,publicPair};
}

const designs = {returns:'privateReturn',loads:'loadGroup',cumulative:'cumulativeLoad'};
const replays = {returns:'--private-return-module',loads:'--load-replay',cumulative:'--cumulative-load-replay'};

function preflight([study,dir,repeat,original,multi,inputs],kind,orders) {
  const reference = placementReference(study,'D',true);
  const sources = () => captureIdentity(dir,repeat,original,multi);
  const captures = sources();
  const returns = kind === 'returns';
  const select = d => selection(d,reference,kind,original,multi);
  const recipe = select(dir);
  const checkBuild = () => build(designs[kind]);
  const current = checkBuild();
  const replay = d => {
    const {matched,...report} = runJson(process.execPath,['test/rust-regions/analysis-oracle.mjs',
      replays[kind],study,d,original,multi,inputs]);
    if (!returns) return {matched,proof:report};
    const {scene,owners,entries,proof} = report;
    check(scene === 'D' && owners === 10 && entries === 84,'roster');
    checkModules(proof);
    return {matched,proof};
  };
  const {matched,proof} = replay(dir);
  const {matched:other,proof:again} = replay(repeat);
  check(count(matched) && matched > 0 && count(other) && other > 0 && same(proof,again) &&
    same(select(repeat),recipe),'repeat');
  const profile = {...reference.study.profiles.D,...recipe};
  if (returns) profile.privateReturn = {...recipe.privateReturn,proof};
  const source = fixtures(inputs).get('D');
  function verify() {
    const paths = source();
    check(fingerprint(paths.map(snapshot)) === profile.inputs && checkBuild() === current &&
      sources() === captures,'identity');
    return paths;
  }
  const paths = verify();
  // An offline score must reproduce the original probe commitment even
  // after the benchmark harness changes. Read the build only from a
  // complete validated ledger. Every launch still requires today's build.
  const measured = orders?.scoreOnly ?
    ledger(orders.out,undefined,returnSchedule(orders.rotation,orders.design)).identity.build : current;
  const stamp = fingerprint([measured,reference.study.identity,captures,profile,proof,matched,other]);
  return {reference,proof,profile,stamp,paths,verify,measured};
}

function execute(action,out,args,kind,orders) {
  const pilot = preflight(args,kind,orders);
  const {proof,profile,stamp,paths,verify} = pilot;
  if (action === 'prepare' && kind === 'returns')
    return {scene:'D',owners:10,entries:84,cpp:proof.cpp.bytes,bytes:proof.original.bytes,copy:proof.copy.bytes,
      candidate:proof.budget.bytes,marked:proof.marked.bytes};
  if (action === 'prepare') return {scene:'D',owners:proof.owners,entries:proof.entries,
    bytes:proof.bytes,candidate:proof.candidate,marked:proof.marked,
    ...(kind === 'cumulative' && {padded:proof.arms.padded.bytes})};
  const path = join(out,'probe.json');
  const recipe = join(out,'profile.json');
  const verifyRecipe = () => check(readFileSync(recipe,'utf8') === JSON.stringify(profile),'recipe');
  if (action === 'record') {
    const {cpus,siblings} = profile;
    check(process.env.DOLPHIN_LINUX_GPU === '1' && same(topology(cpus),siblings),'hardware');
    mkdirSync(out,{mode:0o700});
    const save = (file,v) => writeFileSync(file,JSON.stringify(v),{flag:'wx',mode:0o600});
    save(recipe,profile);
    const env = kind === 'cumulative' ? cumulativeLoadEnvironment({id:'probe',scene:'D'},paths,recipe) :
      {...playbackEnv(process.env,'continue',...paths),BENCH_SCHEDULER:'1',
      BENCH_REFILL:'normal',BENCH_GPR_PLAN:'1',BENCH_PLACEMENT:'weighted',BENCH_PLACEMENT_BATCH:'1',
      BENCH_PLACEMENT_PROFILE:recipe,BENCH_PLACEMENT_PROBE:kind};
    const result = runJson('taskset',['-c',cpus,process.execPath,'test/benchmark.mjs','emulatorjs-worker'],env);
    verify();
    verifyRecipe();
    save(path,{stamp,digest:fingerprint(result),result});
  } else verifyRecipe();
  const row = JSON.parse(readFileSync(path));
  check(row.stamp === stamp && row.digest === fingerprint(row.result),'record');
  const admission = validate(pilot,row.result,kind);
  if (!orders) return admission;
  check(kind === 'returns' ? admission.returns.accepted > 0 :
    admission.groups.every(group => group.fast > 0),'execution');
  return returnOrders(orders,pilot,row);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const kind = ['returns','cumulative'].includes(args[0]) ? args.shift() : 'loads';
  const action = args.shift();
  const out = action === 'prepare' ? undefined : args.shift();
  try {
    let orders;
    if (['run','score','recover'].includes(action)) {
      const dir = args.shift(), index = args.shift();
      check(dir && typeof index === 'string' && /^[0-4]$/.test(index),'order');
      orders = {out:dir,rotation:Number(index),design:designs[kind],
        scoreOnly:action === 'score',
        interrupted:action === 'recover' ? args.shift() : undefined};
    }
    check((orders || ['prepare','record','check'].includes(action)) && args.length === 6,'arguments');
    const run = () => execute(action,out,args,kind,orders);
    const hardware = action === 'record' || (orders && !orders.scoreOnly);
    console.log(JSON.stringify(await (hardware ? withMeasurement(run) : run())));
  } catch (e) {
    console.error(e instanceof NativeReplayError || /^(Load study|Return orders) failed at [a-z ]+$/.test(e.message) ? e.message :
      'Study failed. Expected [returns|cumulative] prepare or record|check PROBE, or run|score|recover PROBE DIR ROTATION [INTERRUPTED], then REFERENCE PLACED REPEAT ORIGINAL MULTI INPUTS.');
    process.exitCode = 1;
  }
}
