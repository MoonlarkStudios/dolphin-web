// SPDX-License-Identifier: GPL-2.0-or-later
// Hold weighted placement fixed. A/B use the original translations, C/D
// use the five-pass batch. Only B/D enable fast gather stores. P and H
// observe C and D separately before any timed launch.
// The dispatch study holds all five passes fixed instead. B/D add
// guarded exits and C/D add gather stores. P trains and H verifies.
// Public pair fixes the same five passes. B/D install the one public
// paired body. P/H count its execution in B/D with gather off/on.
// Endian keeps the paired body and FIFO on. B/D vectorize word loads,
// C/D the other scalar reversals. P/H observe the A/D configurations.
// Lanes keeps the same control. B/D fuse duplicate FPR stores and C/D
// apply both reversal templates. H counts visits to both classes of edit.
// Bias varies signed MEM1 guards in B/D and both reversals in C/D.
// Scalar adds arithmetic-only runs in B/D and runs with loads in C/D.
// Dual dispatch varies single-target sources in B/D and disjoint
// two-target sources in C/D. FIFO and direct paired math stay on.
// The register pilot on scene E is nested: separate, joint, scalar, SIMD.
// It fixes the five passes and does not enable either prior experiment.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {nativeGuest,nativeReplay,NativeReplayError,topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {withMeasurement} from '../measurement.mjs';
import {fixtures,playbackEnv,snapshot} from '../playback-suite.mjs';
import {build} from './gameplay.mjs';
import {dispatchEvidence} from './dispatch-evidence.mjs';
import {dualArm} from './dual-dispatch.mjs';
import {endianArm,endianHits} from './endian-routes.mjs';
import {scalarArm,scalarHits} from './scalar-routes.mjs';
import {gatherEvidence} from './gather-evidence.mjs';
import {gatherBins,gatherNames} from './gather.js';
import {repeatedFactorial,scoreFactorial} from './placement-factorial.mjs';
import {matchReference} from './placement-match.mjs';
import {ledger,placementCosts,restartOrder,scenes as selectedScenes,schedule,verifiedStudy} from './placement-study.mjs';
import {directWorkerPath} from './routes.mjs';
import {registerArms} from './register-routes.mjs';
import {returnArms} from './return-routes.mjs';
import {loadArms} from './load-routes.mjs';
import {replayHistory} from './replay-identity.mjs';
import {publicPairCounts,publicPairEvidence} from './public-pair-evidence.mjs';

const modes = {A:'control',B:'timing',C:'control',D:'timing',P:'probe',H:'hits'};
const batch = id => ['C','D','P','H'].includes(id);
const vectors = design => ['endian','lanes','bias'].includes(design);
const cumulative = design => design === 'scalar' || design === 'dualDispatch' || vectors(design);
const usesPairRecipe = design => design === 'publicPair' || cumulative(design);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = value => hash(JSON.stringify(value));
const check = (ok,stage) => { if (!ok) throw Error('Gather study failed at '+stage); };

export function gatherSchedule(cpus,repetitions = 1,design = 'gather',selection = 'all') {
  check((['gather','dispatch'].includes(design) || usesPairRecipe(design) || design === 'registerRun' && selection === 'E') &&
    repetitions === 1,'design');
  const trials = schedule(cpus,selection,'factorial');
  const probes = trials.filter(t => t.pass === 1 && t.id === 'C').flatMap(t =>
    ['P','H'].map(id => ({...t,pass:0,id,file:t.scene+'-0-'+id+'.json'})));
  return [...probes,...trials];
}

function weighted(paths,profile,parent) {
  return {...playbackEnv(parent,'continue',...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_PLACEMENT:'weighted',
    BENCH_PLACEMENT_PROFILE:profile};
}

export function registerRunEnvironment({id,scene},paths,profile,parent = process.env) {
  check(scene === 'E' && typeof id === 'string' && Object.hasOwn(registerArms,id),'register run arm');
  return {...weighted(paths,profile,parent), BENCH_PLACEMENT_BATCH:'1',
    BENCH_REGISTER_RUN:registerArms[id]};
}

export function gatherEnvironment({id},paths,profile,parent = process.env) {
  check(Object.hasOwn(modes,id),'browser arm');
  return {...weighted(paths,profile,parent), BENCH_GATHER_STORE:modes[id],
    ...(batch(id) && {BENCH_PLACEMENT_BATCH:'1'})};
}

export function publicPairEnvironment({id,scene},paths,profile,parent = process.env) {
  check(typeof id === 'string' && Object.hasOwn(modes,id) && /^[A-E]$/.test(scene),'public pair arm');
  return {...weighted(paths,profile,parent), BENCH_PLACEMENT_BATCH:'1',
    BENCH_GATHER_STORE:['C','D','H'].includes(id) ? 'timing' : 'control',
    BENCH_PUBLIC_PAIR:['P','H'].includes(id) ? 'hits' : modes[id]};
}

export function endianEnvironment({id,scene},paths,profile,parent = process.env,selector = 'BENCH_ENDIAN') {
  endianArm(id);
  check(typeof scene === 'string' && /^[A-E]$/.test(scene) &&
    ['BENCH_ENDIAN','BENCH_LANES','BENCH_BIAS'].includes(selector),'endian arm');
  return {...weighted(paths,profile,parent),BENCH_PLACEMENT_BATCH:'1',[selector]:id};
}

export const laneEnvironment = (trial,paths,profile,parent) => endianEnvironment(trial,paths,profile,parent,'BENCH_LANES');
export const biasEnvironment = (trial,paths,profile,parent) => endianEnvironment(trial,paths,profile,parent,'BENCH_BIAS');

export function scalarEnvironment({id,scene},paths,profile,parent = process.env) {
  scalarArm(id);
  check(typeof scene === 'string' && /^[A-E]$/.test(scene),'scalar arm');
  return {...weighted(paths,profile,parent),BENCH_PLACEMENT_BATCH:'1',BENCH_SCALAR_RUN:id};
}

export function dualEnvironment({id,scene},paths,profile,parent = process.env) {
  dualArm(id);
  check(typeof scene === 'string' && /^[A-E]$/.test(scene),'dual dispatch scene');
  return {...weighted(paths,profile,parent),BENCH_PLACEMENT_BATCH:'1',BENCH_DUAL_DISPATCH:id,
    ...(id !== 'P' && {BENCH_DISPATCH_TRAINING:resolve(dirname(profile),scene+'-0-P.json')})};
}

export function dispatchEnvironment({id,scene},paths,profile,parent = process.env) {
  check(Object.hasOwn(modes,id) && /^[ABCDE]$/.test(scene),'dispatch arm');
  return {...gatherEnvironment({id:'C'},paths,profile,parent),
    BENCH_GATHER_STORE:['C','D'].includes(id) ? 'timing' : 'control',
    BENCH_DISPATCH_EXIT:id === 'P' ? 'train' : id === 'H' ? 'verify' : modes[id],
    ...(id !== 'P' && {BENCH_DISPATCH_TRAINING:resolve(dirname(profile),scene+'-0-P.json')})};
}

export function returnEnvironment({id,scene},paths,profile,parent = process.env) {
  check(scene === 'D' && typeof id === 'string' && Object.hasOwn(returnArms,id),'private return arm');
  return {...weighted(paths,profile,parent),BENCH_PRIVATE_RETURN:returnArms[id],
    ...(id !== 'A' && {BENCH_PLACEMENT_BATCH:'1'})};
}

export function loadEnvironment({id,scene},paths,profile,parent = process.env) {
  check(scene === 'D' && typeof id === 'string' && Object.hasOwn(loadArms,id),'load group arm');
  return {...weighted(paths,profile,parent),BENCH_PLACEMENT_BATCH:'1',BENCH_LOAD_GROUP:loadArms[id]};
}

// Select one fixed composition. No other study flags may leak into
// either the instrumented admission or the four timing treatments.
export function cumulativeLoadEnvironment({id,scene},paths,profile,parent = process.env) {
  check(scene === 'D' && ['A','B','C','D','probe'].includes(id),'cumulative load arm');
  return {...weighted(paths,profile,parent),BENCH_PLACEMENT_BATCH:'1',BENCH_CUMULATIVE_LOAD:id};
}

export function executeArm(trial,paths,profile,design) {
  const {id,cpus,target} = trial;
  if (id === 'N')
    return nativeReplay({...process.env,GAMECUBE_DISC:paths[0],GAMECUBE_STATE:paths[1]},cpus);
  const environment = {gather:gatherEnvironment,dispatch:dispatchEnvironment,
    registerRun:registerRunEnvironment,publicPair:publicPairEnvironment,privateReturn:returnEnvironment,
    loadGroup:loadEnvironment,cumulativeLoad:cumulativeLoadEnvironment,endian:endianEnvironment,
    lanes:laneEnvironment,bias:biasEnvironment,scalar:scalarEnvironment,dualDispatch:dualEnvironment}[design];
  const env = environment(trial,paths,profile);
  return JSON.parse(execFileSync('taskset',['-c',cpus,process.execPath,'test/benchmark.mjs',target],
    {env,timeout:600000,maxBuffer:16<<20,stdio:['ignore','pipe','pipe']}));
}

export function matchedComparison(references,verify,study,design) {
  const record = replayHistory(study.prior);
  const hosts = new Map(), guests = new Map();
  let adapter, browser;
  return (trial,row) => {
    const {scene,id,pass} = trial, native = id === 'N', probe = pass === 0;
    // Historical references may predate adapter receipts. Every new
    // cumulative replay must supply one. replayHistory checks its format and identity.
    if (cumulative(design) && !native) check(row.gpu?.adapterDigest !== undefined,design+' adapter');
    record(row,native);
    const g = native ? nativeGuest(row,trial) : row.guest;
    if (!guests.has(scene)) guests.set(scene,g);
    compareGuest(guests.get(scene),g);
    // Match both historical orders. Their clocks never enter this score.
    const returns = design === 'privateReturn';
    const cpp = returns ? id === 'A' : design === 'gather' && !batch(id);
    const baseline = native ? 'N' : cpp ? 'B' : 'D';
    const matches = study.trials.flatMap((t,i) => t.scene === scene && t.id === baseline ? [i] : []);
    check(matches.length === 2,'reference orders');
    for (const i of matches) {
      const old = study.prior[i];
      compareGuest(native ? nativeGuest(old,study.trials[i]) : old.guest,g);
    }
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    check([cpu,g.wallMs,g.guestSeconds,g.fieldP99Ms].every(n => Number.isFinite(n) && n > 0) &&
      cpu <= g.wallMs+1 && !('outlineCounts' in row) && !('privateExits' in row) &&
      (probe || !Object.keys(row).some(k => k.startsWith('rust'))),'clock or diagnostics');
    const stats = {scene,id,pass,cpu:cpu/g.guestSeconds,guestSeconds:g.guestSeconds,
      wallMs:g.wallMs,speed:1000*g.guestSeconds/g.wallMs,fresh:g.newPresents,
      p99:g.fieldP99Ms,slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      check(adapter && adapter === row.data.adapter,'native adapter');
      return stats;
    }
    browser ??= row.browser;
    check(browser === references[scene].config.browser && browser === row.browser &&
      g.thread.all.cpuProfile === undefined,'browser or sampler');
    if (!hosts.has(id)) hosts.set(id,hostComparison());
    hosts.get(id)(trial,row,{rustHits:probe,returnMode:returns ? returnArms[id] : undefined,
      loadMode:design === 'loadGroup' ? loadArms[id] : undefined,
      cumulativeLoad:design === 'cumulativeLoad' ? id : undefined,
      scalar:design === 'scalar' ? id : undefined,
      dual:design === 'dualDispatch' ? id : undefined,
      endian:vectors(design) ? id : undefined,lanes:design === 'lanes',bias:design === 'bias'});
    const counts = verify[scene](trial,row);
    if (probe) return {scene,id,pass,counts:publicCounts(counts,design,id)};
    check(counts === undefined,'timing counters');
    return {...stats,...placementCosts(row,true),
      ...(returns && {returnSetupMs:row.preparation.prepared.returnSetupMs}),
      ...(['loadGroup','cumulativeLoad'].includes(design) && {loadSetupMs:row.preparation.prepared.loadSetupMs}),
      ...(usesPairRecipe(design) && {pairSetupMs:row.preparation.prepared.publicPair.setupMs}),
      ...(design === 'registerRun' && {registerSetupMs:row.preparation.prepared.registerSetupMs})};
  };
}

// Only these fixed aggregate counters may leave a diagnostic record.
function publicCounts(value,design,id) {
  if (design === 'scalar') {
    const size = id === 'P' ? 4 : 8;
    check(Array.isArray(value) && value.length === size && Object.keys(value).length === size,'scalar totals');
    scalarHits(id,value.slice(0,4),id === 'H' ? value.slice(4) : undefined);
    return Array.from(value);
  }
  if (vectors(design)) {
    const size = id === 'P' ? 4 : 6;
    check(Array.isArray(value) && value.length === size && Object.keys(value).length === size,'endian totals');
    endianHits(id,value.slice(0,4),id === 'H' ? value.slice(4) : undefined);
    return Array.from(value);
  }
  if (design === 'publicPair') return publicPairCounts(value,value.reduce((n,v) => n+v,0));
  if (design === 'registerRun') {
    check(Array.isArray(value) && value.length === 8 && Object.keys(value).length === 8 &&
      Array.from(value).every(n => Number.isSafeInteger(n) && n >= 0),'register totals');
    return Array.from(value);
  }
  if (design === 'dispatch' || design === 'dualDispatch') {
    const keys = ['sites','visits','predictions','covered','hits','local','external'];
    if (design === 'dualDispatch') keys.push('singles','doubles','singleVisits','doubleVisits',
      'singleHits','firstHits','secondHits','direct','cold','interpreted','fallback');
    check(value && Object.keys(value).length === keys.length && keys.every(k =>
      Object.hasOwn(value,k) && Number.isSafeInteger(value[k]) && value[k] >= 0),'dispatch totals');
    return Object.fromEntries(keys.map(k => [k,value[k]]));
  }
  check(value && Object.keys(value).length === gatherNames.length && gatherNames.every(key => {
    const row = value[key];
    return Object.hasOwn(value,key) && row && Object.keys(row).length === gatherBins.length &&
      gatherBins.every(k => Object.hasOwn(row,k) && Number.isSafeInteger(row[k]) && row[k] >= 0);
  }),'counter fields');
  return value;
}

// Four nested arms on one scene. Add the middle step within each
// launch order before averaging. No factorial interaction applies.
export function scoreNested(rows,trials,setup) {
  const result = scoreFactorial(rows,trials,setup);
  check(result.scenes.length === 1,'nested scene');
  const [{orders,mean}] = result.scenes;
  for (const order of orders) {
    delete order.interaction;
    const {B,C} = order.arms;
    order.delta.CB = C.cpu-B.cpu;
    order.cpuChangePercent.CB = 100*(C.cpu/B.cpu-1);
    check(Number.isFinite(order.cpuChangePercent.CB),'nested contrast');
  }
  const average = fn => fn(orders[0])/2+fn(orders[1])/2;
  for (const summary of [mean,result.aggregate.median]) {
    delete summary.interaction;
    summary.delta.CB = average(o => o.delta.CB);
    summary.cpuChangePercent.CB = average(o => o.cpuChangePercent.CB);
    summary.changes.CB = Object.fromEntries(Object.keys(summary.changes.BA).map(k =>
      [k,average(({arms}) => arms.C[k]-arms.B[k])]));
  }
  return result;
}

export function scoreGather(rows,trials,probeOnly = false,design = 'gather') {
  const scenes = trials.filter(t => t.id === 'P').map(t => t.scene);
  const prefix = scenes.length*2;
  check(scenes.length && same(trials,gatherSchedule(trials[0].cpus,1,design,scenes.join(''))) &&
    rows.length === (probeOnly ? prefix : trials.length),'schedule');
  const probes = {};
  for (const [i,{scene,id,pass}] of trials.slice(0,prefix).entries()) {
    const row = rows[i];
    check(row?.scene === scene && row.id === id && row.pass === pass,'probe order');
    (probes[scene] ??= {})[id] = publicCounts(row.counts,design,id);
  }
  if (probeOnly) return {probes};
  if (cumulative(design)) check(rows.slice(prefix).every(row => !('counts' in row)),'timing counters');
  const setup = usesPairRecipe(design) ? 'pairSetupMs' : design === 'registerRun' ? 'registerSetupMs' : undefined;
  if (design === 'registerRun')
    return {probes,...scoreNested(rows.slice(prefix),trials.slice(prefix),setup)};
  const result = scoreFactorial(rows.slice(prefix),trials.slice(prefix),setup);
  // The shared scorer uses grouping for B/A and D/C, batch for C/A and D/B.
  const rename = ({interaction}) => {
    if (design === 'dualDispatch') {
      interaction.singlePoints = interaction.groupingPoints;
      interaction.doublePoints = interaction.batchPoints;
      delete interaction.batchPoints;
    } else if (design === 'scalar') {
      interaction.arithmeticPoints = interaction.groupingPoints;
      interaction.loadPoints = interaction.batchPoints;
      delete interaction.batchPoints;
    } else if (vectors(design)) {
      const key = {endian:'loadPoints',lanes:'lanePoints',bias:'biasPoints'}[design];
      interaction[key] = interaction.groupingPoints;
      interaction[design === 'endian' ? 'otherPoints' : 'endianPoints'] = interaction.batchPoints;
      delete interaction.batchPoints;
    } else if (design === 'dispatch' || design === 'publicPair') {
      interaction[design+'Points'] = interaction.groupingPoints;
      interaction.gatherPoints = interaction.batchPoints;
      delete interaction.batchPoints;
    } else interaction.gatherPoints = interaction.groupingPoints;
    delete interaction.groupingPoints;
  };
  for (const {orders,mean} of result.scenes) {
    orders.forEach(rename);
    rename(mean);
  }
  rename(result.aggregate.median);
  return {probes,...result};
}

export async function gatherStudy(out,reference,inputs,selection = 'all',probeOnly = false,interrupted,
    design = 'gather',trainingDirs) {
  const running = inputs !== undefined;
  check(running || !probeOnly,'probe mode');
  // Resolve the selector before opening any private files. The CLI can
  // exercise its circular dependency even without a measurement ledger.
  const selector = design === 'registerRun' && await import('../desktop/machine/dispatch-costs.mjs');
  const archived = !running && ledger(out,undefined,gatherSchedule);
  if (archived) selection = archived.identity.selection;
  const scenes = selectedScenes(selection);
  const files = [resolve(reference,'suite.json'),resolve(reference)+'-audit.json'];
  if (design === 'registerRun') {
    check(trainingDirs?.dispatch && trainingDirs.captures,'register sources');
    files.push(resolve(trainingDirs.dispatch,'suite.json'),
      ...['browser','transfer'].map(host => resolve(trainingDirs.captures,'E-'+host,'replay.json')));
  } else if (usesPairRecipe(design)) {
    check(trainingDirs?.captures && !trainingDirs.dispatch,'paired sources');
    // Each replay binds code.json by digest. Recheck the complete files
    // in selectPublicPair at startup and replay, outside every timed order.
    for (const scene of scenes) for (const host of ['browser','transfer'])
      files.push(resolve(trainingDirs.captures,scene+'-'+host,'replay.json'));
  } else check(!trainingDirs,'unexpected training sources');
  const source = () => fingerprint(files.map(path => hash(readFileSync(path))));
  const training = source();
  const history = verifiedStudy(reference);
  const {study:{identity:{cpus,siblings}}} = history;
  const trials = gatherSchedule(cpus,1,design,selection);
  const byScene = fn => Object.fromEntries(scenes.map(s => [s,fn(s)]));
  const references = byScene(s => matchReference(history,reference,s,true));
  const profiles = byScene(s => history.study.profiles[s]);
  let evidence = design === 'dispatch' ? dispatchEvidence : gatherEvidence;
  if (design === 'registerRun') {
    // The selector replays the separate dispatch study. Keep its private
    // owner labels in the frozen scene profile only, never in the score.
    const registerRun = await selector.registerRunRecipe(trainingDirs.dispatch,reference,trainingDirs.captures,'E');
    profiles.E = {...profiles.E,registerRun};
    evidence = (await import('./register-run-evidence.mjs')).registerRunEvidence;
  } else if (usesPairRecipe(design)) {
    const {selectPublicPair} = await import('./public-pair-selection.mjs');
    let stamp;
    for (const scene of scenes) {
      const selected = selectPublicPair(trainingDirs.captures,scene,references[scene],stamp);
      stamp = selected.stamp;
      profiles[scene] = {...profiles[scene],publicPair:selected.recipe};
    }
    if (design === 'dualDispatch') {
      evidence = (await import('./dual-evidence.mjs')).dualEvidence;
    } else if (design === 'scalar') {
      evidence = (await import('./scalar-evidence.mjs')).scalarEvidence;
    } else if (vectors(design)) {
      const {endianEvidence} = await import('./endian-evidence.mjs');
      evidence = (ref,recipe) => endianEvidence(ref,recipe,design === 'endian' ? undefined : design);
    } else evidence = publicPairEvidence;
  }
  const validator = () => matchedComparison(references,byScene(s => evidence(references[s],profiles[s].publicPair)),history.study,design);
  const verify = validator();
  check(source() === training,'reference identity');
  const sources = running && fixtures(inputs);
  function fixture(scene) {
    const paths = sources.get(scene)();
    check(fingerprint(paths.map(snapshot)) === profiles[scene].inputs,'playback fixtures');
    return paths;
  }
  if (running) {
    check(process.env.DOLPHIN_LINUX_GPU === '1' && same(topology(cpus),siblings),'hardware');
    const worker = hash(readFileSync(directWorkerPath));
    check(scenes.every(s => references[s].config.worker === worker),'cumulative worker');
    scenes.forEach(fixture);
  }
  const identity = {design,selection,repetitions:1,training,cpus,siblings};
  const current = running && {...identity,profiles,build:build(design)};
  check(!interrupted || (running && !probeOnly),'recovery mode');
  const study = archived || (interrupted ? restartOrder(out,current,gatherSchedule,interrupted) :
    ledger(out,current,gatherSchedule));
  check(Object.entries(identity).every(([k,v]) => same(study.identity[k],v)) &&
    same(study.profiles,profiles) && same(study.trials,trials),'frozen study');
  const rows = study.prior.map((row,i) => verify(trials[i],row));
  if (!running) return scoreGather(rows,trials,false,design);
  const next = trials[rows.length], last = trials[rows.length-1];
  check(!next?.pass || next.pass !== last?.pass || next.scene !== last?.scene,
    'interrupted timing order requires recovery');
  function validate(scene) {
    check(hash(readFileSync(study.profile(scene))) === study.identity.recipes[scene] &&
      source() === training && build(design) === study.identity.build,'build or fixtures');
    return fixture(scene);
  }
  const end = probeOnly ? scenes.length*2 : trials.length;
  check(rows.length <= end,'timed rows in probe prefix');
  for (const trial of trials.slice(rows.length,end)) {
    const {scene,id,pass} = trial;
    const result = await executeArm(trial,validate(scene),study.profile(scene),design);
    validate(scene);
    if (design === 'scalar' && id !== 'N')
      check(Array.isArray(result.profile?.continuity?.gaps),'scalar audio trace');
    let row;
    try {
      row = verify(trial,result);
    } catch (error) {
      if (!pass && design === 'gather' && result.rustGather)
        console.error('Rejected diagnostic',scene,id,JSON.stringify(publicCounts(result.rustGather)));
      throw error;
    }
    study.append(trial,result);
    rows.push(row);
    console.error(rows.length+'/'+end,scene,id,pass,JSON.stringify(row.counts ??
      {cpu:row.cpu,p99:row.p99,audio:row.gameplayAudioMs}));
  }
  // Revalidate stored bytes, even when stopping after the two probes.
  if (!probeOnly) return gatherStudy(out,reference,undefined,selection,false,undefined,design,trainingDirs);
  const prefix = ledger(out,{...identity,profiles,build:build(design)},gatherSchedule);
  const replay = validator();
  return scoreGather(prefix.prior.map((row,i) => replay(trials[i],row)),trials,true,design);
}

// The two complete campaigns must have been recorded against one
// build, topology and set of recipes. Each campaign's training digest
// is checked against its own scene order in gatherStudy. Re-ordered
// sources need not hash identically. Compare the underlying results,
// not the stamped envelopes, to reject replayed rows across studies.
export function independentOrders(first,second) {
  const common = ({selection,training,...invariants}) => invariants;
  check(same(common(first.identity),common(second.identity)),'repeat identity');
  // At most 120 rows. Compare parsed values so object key order cannot
  // disguise a repeated result. Each ledger already checks its own GPU.
  const seen = [];
  let adapter, presenter;
  for (const study of [first,second]) {
    const native = study.prior.find(r => r.target === 'desktop');
    adapter ??= native?.data?.adapter;
    check(adapter && native?.data?.adapter === adapter,'repeat native adapter');
    for (const row of study.prior) {
      check(!seen.some(previous => same(previous,row)),'reused repeat');
      seen.push(row);
      if (row.target !== 'desktop') {
        const current = row.gpu?.adapterDigest ?? 'legacy';
        if (cumulative(study.identity.design))
          check(typeof current === 'string' && /^[a-f0-9]{64}$/.test(current),'repeat '+first.identity.design+' adapter');
        presenter ??= current;
        check(presenter === current,'repeat browser adapter');
      }
    }
  }
}

async function repeatStudy(design,directories,reference,captures) {
  const trials = [], reports = [];
  for (const dir of directories) {
    const receipt = () => hash(readFileSync(resolve(dir,'suite.json')));
    const digest = receipt();
    trials.push(ledger(dir,undefined,gatherSchedule));
    const report = await gatherStudy(dir,reference,undefined,undefined,false,undefined,
      design,captures ? {captures} : undefined);
    check(receipt() === digest,'repeat changed');
    reports.push(report);
  }
  independentOrders(...trials);
  const result = repeatedFactorial(...reports);
  // Fresh training can change both the width and the destinations at
  // a source. Identify policy replications without revealing the keys.
  if (design === 'dualDispatch') result.dispatchRepeat = dispatchRepeat(...trials);
  return result;
}

export function dispatchRepeat(first,second) {
  function targets(study,scene) {
    const i = study.trials.findIndex(t => t.scene === scene && t.id === 'H');
    const {recipe,candidate,subsets} = study.prior[i].preparation.prepared.dispatchExit;
    return {recipe,candidate,subsets};
  }
  const changed = [...'ABCDE'].filter(s => !same(targets(first,s),targets(second,s)));
  return {comparison:changed.length ? 'policy' : 'same-guards',changed};
}

async function main(args) {
  const design = ['dispatch','registerRun','publicPair','endian','lanes','bias','scalar','dualDispatch'].includes(args[0]) ? args.shift() : 'gather';
  const [action,out,reference] = args;
  const register = design === 'registerRun', pair = usesPairRecipe(design);
  const dirs = register ? {dispatch:args[3],captures:args[4]} : pair && {captures:args[3]};
  const required = register ? 5 : pair ? 4 : 3;
  const [inputs,selection,interrupted] = register ? [args[5],'E',args[6]] : args.slice(required);
  try {
    if (action === 'repeat') {
      const [first,second,study,captures] = args.slice(1);
      check(!register && args.length === (pair ? 5 : 4),'repeat arguments');
      console.log(JSON.stringify(await repeatStudy(design,[first,second],study,captures)));
      process.exitCode = 0;
      return;
    }
    if (!out || !reference || !(action === 'check' && args.length === required ||
        action === 'recover' && inputs && selection && interrupted && args.length === required+(register ? 2 : 3) ||
        ['probe','run'].includes(action) && inputs && args.length <= required+(register ? 1 : 2)))
      throw Error('Invalid command');
    const execute = () => gatherStudy(out,reference,inputs,selection,action === 'probe',interrupted,design,dirs);
    console.log(JSON.stringify(await (inputs ? withMeasurement(execute) : execute())));
    process.exitCode = 0;
  } catch (error) {
    if (error instanceof NativeReplayError) console.error(error.message);
    else if (action === 'repeat') console.error('Expected two independent, rotated five-scene studies. '+
      'Use repeat FIRST SECOND REFERENCE and CAPTURES_DIR for publicPair, endian, lanes, bias, scalar or dualDispatch.');
    else if (register) console.error('Study failed. Expected registerRun probe|run DIR REFERENCE DISPATCH_DIR '+
      'CAPTURES_DIR INPUTS, recover NEW_DIR REFERENCE DISPATCH_DIR CAPTURES_DIR INPUTS INTERRUPTED_DIR '+
      'or check DIR REFERENCE DISPATCH_DIR CAPTURES_DIR.');
    else if (pair) console.error('Study failed. Expected '+design+' probe|run DIR REFERENCE CAPTURES_DIR INPUTS [SCENES|all], '+
      'recover NEW_DIR REFERENCE CAPTURES_DIR INPUTS SCENES INTERRUPTED_DIR or check DIR REFERENCE CAPTURES_DIR.');
    else console.error('Study failed. Expected [dispatch] probe|run DIR REFERENCE INPUTS [SCENES|all], '+
      'recover NEW_DIR REFERENCE INPUTS SCENES INTERRUPTED_DIR or check DIR REFERENCE.');
  }
}

// The register selector imports this module to verify its dispatch ledger.
// Finish module evaluation before waiting for that lazy import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A pending promise alone cannot keep Node alive. Require a complete report.
  process.exitCode = 1;
  void main(process.argv.slice(2));
}
