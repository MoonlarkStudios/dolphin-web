// SPDX-License-Identifier: GPL-2.0-or-later
// Freeze grouping and the two trained regions before testing direct
// compilation. Reuse the placement ledger, verified preparation audit,
// controller replays, per-arm host comparison and cost definitions.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {load} from '../desktop/machine/compare.mjs';
import {recoverBlocks} from '../desktop/machine/multi-entry.mjs';
import {nativeGuest,nativeReplay,topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {withMeasurement} from '../measurement.mjs';
import {fixtures,playbackEnv,snapshot} from '../playback-suite.mjs';
import {checkRecipe} from './call-study.mjs';
import {build} from './gameplay.mjs';
import {pairedEvidence,pairedVariant} from './paired-call-evidence.mjs';
import {placedEvidence,variant} from './placed-call-evidence.mjs';
import {placedScenes,schedule,scorePlacedCalls} from './placed-call-score.mjs';
import {ledger,placementCosts,placementReference,profilePlacement} from './placement-study.mjs';
import {directWorkerPath,workerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = value => hash(JSON.stringify(value));
const byScene = (design,fn) => Object.fromEntries(placedScenes(design).map(scene => [scene,fn(scene)]));
const check = (ok,stage) => { if (!ok) throw Error('Placed call study failed at '+stage); };

const arm = (trial,design) => design === 'pairedCalls' ? pairedVariant(trial) : variant(trial,design);

function execute(trial,paths,profile,recipe,design) {
  const {id,cpus,target} = trial;
  if (id === 'N')
    return nativeReplay({...process.env,GAMECUBE_DISC:paths[0],GAMECUBE_STATE:paths[1]},cpus);
  const {mode,pass,parent,batch,probe} = arm(trial,design);
  const env = {...playbackEnv(process.env,'continue',...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal',BENCH_GPR_PLAN:'1',BENCH_PLACEMENT:'weighted',
    BENCH_PLACEMENT_PROFILE:profile,...(recipe && {BENCH_CALL_RECIPE:recipe}),
    BENCH_RUST_REGIONS:mode,BENCH_RUST_PASS:pass,
    ...(batch && {BENCH_PLACEMENT_BATCH:'1'}),...(probe && parent && {BENCH_PARENT_EXITS:'1'})};
  const result = execFileSync('taskset',['-c',cpus,process.execPath,'test/benchmark.mjs',target],
    {env,timeout:600000,stdio:['ignore','pipe','pipe']});
  return JSON.parse(result);
}

function comparison(references,calls,selections,design) {
  const verify = design === 'pairedCalls' ? pairedEvidence : placedEvidence;
  const evidence = byScene(design,s => verify(references[s],calls[s],selections[s],design));
  const compare = new Map(), guests = new Map(), seen = new Set();
  let adapter, browser;
  return (trial,row) => {
    const {scene,id,pass} = trial, native = id === 'N', probe = !pass;
    const digest = fingerprint(row);
    check(!seen.has(digest),'duplicate result');
    seen.add(digest);
    const g = native ? nativeGuest(row,trial) : row.guest;
    const {study,config} = references[scene];
    if (!guests.has(scene)) guests.set(scene,g);
    compareGuest(guests.get(scene),g);
    // Check both orders of the matched historical control. No historical
    // clocks enter any paired estimate or native denominator.
    const baseline = native ? 'N' : arm(trial,design).batch ? 'D' : 'B';
    const matches = study.trials.flatMap((t,i) => t.scene === scene && t.id === baseline ? [i] : []);
    check(matches.length === 2,'reference orders');
    for (const index of matches) {
      const old = study.prior[index];
      compareGuest(native ? nativeGuest(old,study.trials[index]) : old.guest,g);
    }
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    check(cpu > 0 && cpu <= g.wallMs+1 && g.guestSeconds > 0 &&
      !('outlineCounts' in row) && !('privateExits' in row),'clock');
    const stats = {scene,id,pass,cpu:cpu/g.guestSeconds,guestSeconds:g.guestSeconds,
      wallMs:g.wallMs,speed:1000*g.guestSeconds/g.wallMs,fresh:g.newPresents,
      p99:g.fieldP99Ms,slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      check(adapter && adapter === row.data.adapter && !Object.keys(row).some(k => k.startsWith('rust')),
        'native adapter or diagnostics');
      return stats;
    }
    browser ??= row.browser;
    check(browser === config.browser && browser === row.browser && !g.thread.all.cpuProfile,
      'browser or sampling');
    if (!compare.has(id)) compare.set(id,hostComparison());
    compare.get(id)(trial,row,{rustHits:probe});
    const counts = evidence[scene](trial,row);
    if (probe) return {scene,id,pass,counts};
    return {...stats,...placementCosts(row,true)};
  };
}

export async function placedCalls(out,reference,leaf,parent,inputs,repetitions = 1) {
  return studyDirect('placedCalls',out,reference,{D:resolve(leaf),E:resolve(parent)},inputs,repetitions);
}

export async function pairedCalls(out,reference,a,b,inputs,repetitions = 1) {
  return studyDirect('pairedCalls',out,reference,{A:resolve(a),B:resolve(b)},inputs,repetitions);
}

// Match the analyzed owner against an independent CPU sample. The public
// short entry repeats the long entry's suffix. Hash both occurrences in
// analyzer order, even where their guest addresses coincide.
export function registerSource(design,bodies,samples) {
  const restore = design === 'registerRestore';
  check(restore || design === 'registerSave','register design');
  const owners = bodies.filter(b => restore ?
    b.entries.length === 11 && b.ops?.length === 81 && b.lengths.includes(22) &&
      b.ops.some(([,w]) => w >>> 26 === 19 && (w >>> 1 & 1023) === 50) :
    b.entries.length === 1 && b.ops?.length === 32 && b.ops.some(([,w]) => w >>> 26 === 47) &&
      b.ops.some(([,w]) => w >>> 26 === 31 && (w >>> 1 & 1023) === 83));
  check(owners.length === 1,'profiled owner');
  const [{entries,lengths,ops,name}] = owners;
  const entry = entries[0];
  const sample = samples.find(b => b.name === name && b.ms > 0 && b.entry === entry &&
    same(b.entries,entries) && same(b.ops,ops));
  check(sample,'sampled owner');
  let start = 0;
  const blocks = lengths.map((length,i) => {
    const block = ops.slice(start,start+length);
    check(length > 0 && block.length === length && block.every(([pc,word],j) =>
      pc === entries[i]+4*j && word === (word >>> 0)),'ordered operations');
    start += length;
    return block;
  });
  check(start === ops.length && blocks.length === entries.length,'entry lengths');
  if (restore) {
    // Older browser captures omit lengths. Recover boundaries independently
    // from sampled PCs and require agreement with any explicit metadata too.
    const sampled = recoverBlocks(sample);
    check(sampled && same(sampled.blocks.map(b => b.length),lengths) &&
      (sample.lengths === undefined || same(sample.lengths,lengths)) &&
      (sample.blockCount === undefined || sample.blockCount === blocks.length),'sampled blocks');
    const long = blocks.filter(b => b.length === 22);
    check(long.length === 1 && long[0][0][1] >>> 26 === 46 &&
      blocks.some(b => b.length === 21 && same(b,long[0].slice(1))),'overlapping restore');
    return hash(Uint32Array.of(entry,...blocks.flatMap(b =>
      [b[0][0],b.length,...b.map(([,word]) => word)])));
  }
  return hash(Uint32Array.of(entry,...ops.map(([,word]) => word)));
}

async function registerStudy(design,out,reference,capture,inputs,repetitions = 1) {
  await profilePlacement(reference,capture,'D');
  const dir = 'test-results/'+capture+'-d';
  const source = registerSource(design,load(dir,'transfer','D').profile.bodies,
    load(dir,'browser','D').profile.bodies);
  return studyDirect(design,out,reference,{},inputs,repetitions,{D:source});
}

export const registerSaves = (...args) => registerStudy('registerSave',...args);
export const registerRestores = (...args) => registerStudy('registerRestore',...args);

async function studyDirect(design,out,reference,recipe,inputs,repetitions,targets) {
  const running = inputs !== undefined;
  const references = byScene(design,scene => placementReference(reference,scene,true));
  const first = references[placedScenes(design)[0]];
  const {cpus,siblings,build:measured} = first.study.identity;
  const profiles = byScene(design,s => references[s].study.profiles[s]);
  const calls = targets ?? Object.fromEntries(Object.entries(recipe).map(([s,file]) => [s,hash(readFileSync(file))]));
  const selections = byScene(design,s => {
    if (!recipe[s]) return;
    const bytes = readFileSync(recipe[s]);
    if (design !== 'pairedCalls') return checkRecipe(bytes,{
      recipe:calls[s],inputs:profiles[s].inputs,cpus,siblings,plan:s === 'D' ? 'leaf' : 'parent',scene:s});
    const config = JSON.parse(bytes);
    check(config.scene === s && config.inputs === profiles[s].inputs && config.cpus === cpus &&
      same(config.siblings,siblings) && !('recipe' in config) && fingerprint(config) === calls[s],
      'paired selection');
    return {...config,recipe:calls[s]};
  });
  const source = () => fingerprint([hash(readFileSync(resolve(reference,'suite.json'))),
    hash(readFileSync(resolve(reference)+'-audit.json')),calls,measured]);
  const training = source();
  if (running) {
    schedule(cpus,repetitions,design);
    check(process.env.DOLPHIN_LINUX_GPU === '1' && same(topology(cpus),siblings),'hardware');
    check(hash(readFileSync(design === 'placedCalls' ? workerPath : directWorkerPath)) === first.config.worker,'cumulative worker');
  }
  const identity = {design,selection:placedScenes(design).join(''),training,calls,cpus,siblings};
  const study = ledger(out,running ? {...identity,profiles,build:build(design),repetitions} :
    undefined,schedule);
  check(Object.entries(identity).every(([k,v]) => same(study.identity[k],v)) &&
    same(study.profiles,profiles),'frozen inputs');
  const {trials,prior} = study;
  const verify = comparison(references,calls,selections,design);
  const rows = prior.map((row,i) => verify(trials[i],row));
  const sources = running && fixtures(inputs);
  function validate(scene) {
    const paths = sources.get(scene)();
    check(fingerprint(paths.map(snapshot)) === profiles[scene].inputs &&
      (!recipe[scene] || hash(readFileSync(recipe[scene])) === calls[scene]) &&
      hash(readFileSync(study.profile(scene))) === study.identity.recipes[scene] &&
      source() === training && build(design) === study.identity.build,'build or fixtures');
    return paths;
  }
  for (const trial of trials.slice(rows.length)) {
    const {scene,id,pass} = trial;
    const result = await execute(trial,validate(scene),study.profile(scene),recipe[scene],design);
    validate(scene);
    const row = verify(trial,result);
    study.append(trial,result);
    rows.push(row);
    console.error(rows.length+'/'+trials.length,scene,id,pass,
      JSON.stringify(row.counts ?? {cpu:row.cpu,p99:row.p99,audio:row.gameplayAudioMs}));
  }
  if (running) return studyDirect(design,out,reference,recipe,undefined,undefined,targets);
  return scorePlacedCalls(rows,trials,design);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,out,reference,leaf,parent,inputs,repetitions] = process.argv.slice(2);
  try {
    let result;
    if (['save-check','restore-check'].includes(cmd) && process.argv.length === 6 ||
        ['save-run','restore-run'].includes(cmd) && parent && process.argv.length <= 8) {
      const run = cmd.startsWith('restore-') ? registerRestores : registerSaves;
      const execute = () => run(out,reference,leaf,parent,Number(inputs ?? 1));
      result = await (parent ? withMeasurement(execute) : execute());
    } else {
      const pair = cmd?.startsWith('pair-'), action = pair ? cmd.slice(5) : cmd;
      if (!parent || !(action === 'check' && process.argv.length === 7 ||
          action === 'run' && inputs && process.argv.length <= 9)) throw Error('Invalid command');
      const execute = () => (pair ? pairedCalls : placedCalls)(out,reference,leaf,parent,inputs,Number(repetitions ?? 1));
      result = await (inputs ? withMeasurement(execute) : execute());
    }
    console.log(JSON.stringify(result));
  } catch {
    console.error('Placed study failed. Expected run DIR REFERENCE LEAF PARENT INPUTS [REPETITIONS], pair-run DIR REFERENCE A B INPUTS [REPETITIONS], or save-run/restore-run DIR REFERENCE CAPTURE INPUTS [REPETITIONS]. Use check, pair-check, save-check or restore-check without INPUTS or repetitions to replay.');
    process.exitCode = 1;
  }
}
