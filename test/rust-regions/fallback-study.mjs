// SPDX-License-Identifier: GPL-2.0-or-later
// Local only. Each cell uses a new process. Never score the instrumented arm.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {hostComparison} from '../compare-hosts.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {checkCores, nativeGuest, nativeReplay, topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {build, checkBlockInputs, checkBlockProbes, checkCompiler, checkLowering} from './gameplay.mjs';
import {validateFpProbe, checkFpArm} from './fp-checks.mjs';
import {checkPairedHits} from './paired-counts.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const valid = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const read = file => JSON.parse(readFileSync(file));
const save = (file, data) => writeFileSync(file, data, {flag:'wx', mode:0o600});
const worker = 'emulatorjs-worker';
const variants = {A:'pairedSplit', B:'pairedBridge', C:'pairedMerged', D:'pairedSplit',
  H:'pairedBody', P:'pairedSplit', Q:'pairedSplit', F:'pairedSplit', T:'pairedSplit', R:'pairedSplit'};
const orders = ['ABCDHN','BCDHNA','CDHNAB','DHNABC','HNABCD'];
const passMode = id => ['A','F','Q'].includes(id) ? 'control' : ['P','R'].includes(id) ? 'hits' : 'timing';
const identity = () => hash(JSON.stringify([build('pairedSplit'),
  ...['fallback-layout','private-fp','fp-pass'].map(name => hash(readFileSync('test/rust-regions/'+name+'.js')))]));

// Rotate the start between scenes, then reverse every row. Each browser
// and native host gets the same mean position within its own scene.
// P, Q and R record the two kinds of private handoffs separately or
// together. No instrumented run enters a timing contrast.
export function schedule(cpus, plan = 'all') {
  if (!['all','repeatD','pilot','fp','compose','audioE'].includes(plan)) throw Error('Invalid fallback schedule');
  const fp = plan === 'fp', compose = plan === 'compose';
  const scenes = plan === 'all' || fp ? 'DABEC' : compose ? 'DA' : plan === 'audioE' ? 'E' : 'D';
  const cadence = new Map(playbackScenes);
  const trials = [];
  for (const pass of plan === 'pilot' ? [1] : [1,2]) {
    for (const [index,scene] of [...scenes].entries()) {
      const order = [...(fp ? ['AFN','FNA','NAF'][index%3] : compose ? ['ATNFD','FDATN'][index] :
        plan === 'audioE' ? 'ACDN' : plan === 'repeatD' ? 'CANDBH' : orders[index])];
      if (pass === 2) order.reverse();
      else if (compose) order.unshift('P','Q','R');
      else order.unshift(fp ? 'Q' : 'P');
      for (const id of order) trials.push({id, cpus, pass, scene, cadence:cadence.get(scene),
        arm:'continue', refill:'normal', target:id === 'N' ? 'desktop' : worker,
        file:[scene, pass, id].join('-') + '.json'});
    }
  }
  return trials;
}

function execute({id, cpus}, paths) {
  if (id === 'N') return nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus);
  const env = {...playbackEnv(process.env, 'continue', ...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_FALLBACK_STUDY:'1',
    ...(['Q','F','T','R'].includes(id) && {BENCH_FP_OUTLINE:['Q','R'].includes(id) ? 'hits' : 'timing'}),
    BENCH_RUST_REGIONS:passMode(id), BENCH_RUST_PASS:variants[id]};
  return JSON.parse(execFileSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', worker],
    {env, timeout:600000, stdio:['ignore','pipe','inherit']}));
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const time = n => Number.isFinite(n) && n >= 0;
export function confirmStudy(p, row, id, prior) {
  const s = p.study;
  if (!s || !valid(s.owners) || !valid(s.payload) || !count(s.count) || !s.count ||
      !count(s.workers) || s.workers !== p.warmed || s.workers > p.modules ||
      !time(s.warm) || !time(s.compile) || (s.workers > 0 && !(s.warm + s.compile > 0)) ||
      !count(row.memory?.renderers) || !row.memory.renderers || !(row.memory.rssMiB > 0) ||
      !time(row.memory.rssMiB) || !valid(p.planDigest))
    throw Error('Incomplete fallback observations');
  if (!['A','F','Q'].includes(id) && (p.rust.changed !== s.count || p.rust.large !== 1))
    throw Error('Changed selected function count');
  if (prior && (['planDigest','entries','total','compiled','modules','deferred','refused'].some(k => prior[k] !== p[k]) ||
      prior.study.owners !== s.owners || prior.study.count !== s.count ||
      (id !== 'H' && prior.study.payload !== s.payload)))
    throw Error('Unmatched original plan, owners or emitted payload');
}

function comparison() {
  const perArm = new Map(Object.keys(variants).map(id => [id,hostComparison()]));
  const references = new Map(), seen = new Set();
  let browser, adapter;
  return (trial, row) => {
    const {id,scene,pass} = trial;
    const fingerprint = hash(JSON.stringify(row));
    if (seen.has(fingerprint)) throw Error('Duplicate launch');
    seen.add(fingerprint);
    const ref = references.get(scene) ?? {edits:new Map(), sizes:{}};
    references.set(scene, ref);
    const native = id === 'N', probe = ['P','Q','R'].includes(id);
    const g = native ? nativeGuest(row, trial) : row.guest;
    ref.guest ??= g;
    compareGuest(ref.guest, g);
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    if (!(cpu > 0 && cpu <= g.wallMs + 1 && g.guestSeconds > 0)) throw Error('Invalid CPU clock');
    const stats = {scene, pass, id, cpu:cpu/g.guestSeconds, speed:1000*g.guestSeconds/g.wallMs,
      fresh:g.newPresents, p99:g.fieldP99Ms, slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      if (!adapter || row.data.adapter !== adapter) throw Error('Changed native adapter');
      return stats;
    }
    browser ??= row.browser;
    if (browser !== row.browser || g.thread.all.cpuProfile !== undefined)
      throw Error('Different browser or unexpected sampling');
    perArm.get(id)(trial, row, {rustHits:probe});
    const p = row.preparation.prepared;
    checkCompiler(p.regionCompiler);
    if (id === 'Q' && JSON.stringify(p.rust) !== JSON.stringify(p.outline))
      throw Error('Inconsistent FP counter receipt');
    checkBlockInputs(id === 'Q' ? {...p,rust:undefined} : p, ref.original?.blockInputs);
    if (id !== 'Q')
      checkLowering(probe ? 'hits' : ['A','F'].includes(id) ? 'cpp' : 'rust', p.rust, variants[id]);
    if (['Q','F','T','R'].includes(id))
      checkFpArm(p,id === 'F' ? ref.fpProbe : id === 'T' ? ref.mixed : null,probe ? 'hits' : 'timing');
    else if (p.outline) throw Error('Unplanned FP edits');
    confirmStudy(p, row, id, ref.original);
    ref.original ??= p;
    const {study:s} = p;
    const signature = JSON.stringify([p.codeBytes, p.rust, s.owners, s.payload, p.outline]);
    if (ref.edits.has(id) && signature !== ref.edits.get(id)) throw Error('Changed installed arm');
    ref.edits.set(id, signature);
    if (id === 'Q') {
      ref.fpProbe = p;
      return {scene,pass,id,...validateFpProbe(p.outline,row.outlineCounts,row.rustHits)};
    }
    if (id !== 'R' && row.outlineCounts) throw Error('Unexpected FP counters');
    if (probe) {
      checkPairedHits(row);
      const {small,large} = row.privateExits;
      for (const part of [small,large])
        if (!count(part?.completed) || !count(part?.handoffs) || part.completed > part.handoffs)
          throw Error('Missing handoff evidence');
      if (id === 'R') {
        if (JSON.stringify(p.rust) !== JSON.stringify(ref.probe.rust))
          throw Error('Changed split marker payload');
        ref.mixed = p;
        const fp = validateFpProbe(p.outline,row.outlineCounts,row.outlineCounts?.entries);
        return {id,scene,pass,fp,outcomes:row.rustPaired,exits:row.privateExits,functions:s.count};
      }
      ref.probe = p;
      return {id, scene, pass, outcomes:row.rustPaired, exits:row.privateExits, functions:s.count};
    }
    if (row.privateExits || row.rustPaired || row.rustHits !== undefined) throw Error('Instrumented timing');
    if (id === 'D' || id === 'T') {
      if (JSON.stringify({...ref.probe.rust,mode:'timing'}) !== JSON.stringify(p.rust))
        throw Error('Changed split payload');
      if (id === 'D') checkBlockProbes(ref.probe.codeBytes, p.codeBytes, 6*s.count);
      else checkBlockProbes(ref.mixed.codeBytes, p.codeBytes, 6*s.count+p.outline.sites+p.outline.changed);
    }
    const {warmup,gameplay} = row.profile.continuity;
    ref.sizes[id] = p.codeBytes;
    for (const [base,outlined] of [['A','F'],['D','T']]) {
      if (base in ref.sizes && outlined in ref.sizes && ref.sizes[outlined] >= ref.sizes[base])
        throw Error('No FP module reduction');
    }
    return {...stats,...(p.outline && {changed:p.outline.changed,sites:p.outline.sites}),
      code:p.codeBytes, bytes:p.bytes, prep:p.ms, install:g.regions.installMs,
      warmed:s.workers, compile:s.compile, warm:s.warm, modules:p.modules,
      runtimeCompiles:g.compiles, runtimeCompileMs:g.compileMs,
      installed:g.regions.bytes, ...row.memory, max:g.fieldMaxMs, drops:row.gpu.dropped,
      audio:gameplay.uncoveredMs, warmup: warmup.uncoveredMs, rendererCpu:row.profile.browser.rendererCpu};
  };
}

export function checkStudy(out) {
  const {cpus, plan, siblings, inputs, perScene, build, reports} = read(join(out,'suite.json'));
  checkCores(cpus,siblings);
  const trials = schedule(cpus,plan);
  if (!valid(inputs) || !valid(build) || !playbackScenes.every(([scene]) => valid(perScene?.[scene])) || !Array.isArray(reports) || reports.length !== trials.length ||
      readdirSync(out).length !== trials.length + 1) throw Error('Incomplete fallback ledger');
  const verify = comparison();
  return trials.map((t,i) => {
    const bytes = readFileSync(join(out,t.file));
    const row = JSON.parse(bytes);
    if (reports[i][0] !== t.file || reports[i][1] !== hash(bytes) || row.file !== t.file ||
        row.build !== build || row.inputs !== inputs || row.sceneInputs !== perScene[t.scene] || row.id !== t.id)
      throw Error('Changed timing evidence');
    return verify(t,row.result);
  });
}

async function run(out, inputs, cpus, plan = 'all') {
  if (process.env.DOLPHIN_LINUX_GPU !== '1') throw Error('Expected hardware GPU');
  const sources = fixtures(inputs);
  const files = () => hash(JSON.stringify([...sources.values()].map(source => source().map(snapshot))));
  const perScene = Object.fromEntries([...sources].map(([scene,f]) => [scene,hash(JSON.stringify(f().map(snapshot)))]));
  const manifest = {cpus, plan, siblings:topology(cpus), inputs:files(), perScene, build:identity(), reports:[]};
  const trials = schedule(cpus,plan);
  const verify = comparison();
  mkdirSync(out,{mode:0o700});
  for (const trial of trials) {
    const {scene, file, id} = trial;
    const result = await execute(trial,sources.get(scene)());
    if (files() !== manifest.inputs || identity() !== manifest.build) throw Error('Changed benchmark inputs');
    const bytes = JSON.stringify({file,id,inputs:manifest.inputs,sceneInputs:perScene[scene],build:manifest.build,result});
    save(join(out,file),bytes);
    manifest.reports.push([file,hash(bytes)]);
    const stats = verify(trial,result);
    console.error(manifest.reports.length + '/' + trials.length, file, JSON.stringify(stats));
  }
  save(join(out,'suite.json'),JSON.stringify(manifest));
  return checkStudy(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,out,...args] = process.argv.slice(2);
  if (cmd === 'run' && out && [2,3].includes(args.length)) console.log(JSON.stringify(await run(out,...args)));
  else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(checkStudy(out)));
  else throw Error('Use run NEW_DIR INPUTS CPUS [all|repeatD|pilot|fp|compose|audioE] or check DIR');
}
