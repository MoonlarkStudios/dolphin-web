// SPDX-License-Identifier: GPL-2.0-or-later
// Replay on the same scenes used for placement training. A is original,
// B is weighted, N is native. The factorial comparison adds C and D,
// respectively A and B plus the same batch of five Rust passes.
// Keep recipes, hashes and raw rows private.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {placementProfile} from '../desktop/machine/placement-profile.mjs';
import {checkCores, nativeGuest, nativeReplay, topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {withMeasurement} from '../measurement.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {build, checkCompiler, checkLowering} from './gameplay.mjs';
import {workerPath} from './routes.mjs';
import {scoreFactorial} from './placement-factorial.mjs';
import {matchReference} from './placement-match.mjs';
import {replayHistory} from './replay-identity.mjs';

const worker = 'emulatorjs-worker';
const cadences = new Map(playbackScenes);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const count = n => Number.isSafeInteger(n) && n >= 0;
const recipeName = scene => scene + '-profile.json';
const totals = ['clusters','moved','gained','lost','indirectGained','indirectLost','cpuUs'];

export function scenes(selection) {
  if (selection === 'all') return [...'AEBCD'];
  if (typeof selection !== 'string' || !/^[A-E]{1,5}$/.test(selection) ||
      new Set(selection).size !== selection.length) throw Error('Invalid placement scenes');
  return [...selection];
}

// Five-treatment Williams design. Over five scenes each treatment has
// each position twice and each ordered pair of neighbors occurs twice.
const square = ['ABNCD','BCADN','CDBNA','DNCAB','NADBC'];
const batchArm = id => id === 'C' || id === 'D';
const groupedArm = id => id === 'B' || id === 'D';

export function schedule(cpus, selection, design = 'placement', rotation = 0) {
  parseCpus(cpus,4);
  if (!['placement','factorial'].includes(design) || !Number.isInteger(rotation) ||
      rotation < 0 || rotation >= square.length || rotation && design !== 'factorial')
    throw Error('Unknown placement design');
  return scenes(selection).flatMap((scene,i) => [1,2].flatMap(pass => {
    const opening = design === 'factorial' ? square[(i+rotation)%square.length] : i%2 ? 'NBA' : 'ABN';
    const order = pass === 1 ? opening : [...opening].reverse();
    return [...order].map(id => ({scene, cadence:cadences.get(scene), pass, id, cpus,
      arm:'continue', refill:'normal', target:id === 'N' ? 'desktop' : worker,
      file:[scene,pass,id].join('-') + '.json'}));
  }));
}

function execute({id,cpus}, paths, profile, audit = false) {
  if (id === 'N') return nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus);
  // playbackEnv drops all inherited BENCH_* switches, including diagnostics.
  const env = {...playbackEnv(process.env,'continue',...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_PLACEMENT:groupedArm(id) ? 'weighted' : 'control',
    ...(batchArm(id) && {BENCH_PLACEMENT_BATCH:'1'}),
    BENCH_PLACEMENT_PROFILE:profile, ...(audit && {BENCH_PLACEMENT_AUDIT:'1'})};
  return JSON.parse(execFileSync('taskset',['-c',cpus,process.execPath,'test/benchmark.mjs',worker],
    {env,timeout:600000,stdio:['ignore','pipe','pipe']}));
}

function receipt(value) {
  return digest(value?.digest) && Object.entries(value).every(([k,v]) => k === 'digest' || count(v));
}

function proposal(plan, profile) {
  if (!receipt(plan) || !totals.every(k => count(plan[k]))) return false;
  if (!plan.clusters) return totals.every(k => plan[k] === 0);
  return plan.moved >= 2*plan.clusters && plan.moved <= 24*plan.clusters &&
    plan.moved <= profile.owners.length && plan.cpuUs <= profile.owners.reduce((n,o) => n+o.cpuUs,0) &&
    plan.gained+plan.indirectGained > plan.lost+plan.indirectLost;
}

function coverage(proof, owners, entries) {
  return receipt(proof) && proof.claimed === owners.length && proof.entries === entries &&
    proof.claimed <= proof.fragments && proof.bytes >= proof.fragments &&
    ['members','refused','continuations','relocations'].every(k => count(proof[k])) &&
    proof.members-proof.refused+proof.continuations === proof.fragments;
}

// Check the proposed clustering even when the original order is installed.
// Its digest and the observed installed queue digest are separate identities.
export function placementEvidence(profiles) {
  const proposals = new Map(), installed = new Map(), queues = new Map(), lowered = new Map();
  return ({scene,id}, p) => {
    const profile = profiles[scene];
    const {applied,proof,plan,batch} = p.placement ?? {};
    if (!['A','B','C','D'].includes(id) || applied !== groupedArm(id) ||
        (batch !== undefined) !== batchArm(id) || 'audit' in (p.placement ?? {}) ||
        !coverage(proof,profile.owners,p.entries) || !proposal(plan,profile) ||
        !digest(p.planDigest) || (p.planDigest !== profile.planDigest) !== (applied && plan.clusters > 0) ||
        p.entries !== profile.owners.reduce((n,o) => n+o.entries.length,0) ||
        ((!applied || !plan.clusters) && p.modules !== profile.owners.at(-1).group+1) ||
        ['rust','rustSource','study','outline','blockInputs','blockSelection','call','chainStub'].some(k => k in p))
      throw Error('Invalid placement evidence');
    const proposed = {proof,plan};
    if (proposals.has(scene) && !same(proposals.get(scene),proposed))
      throw Error('Different placement proposal');
    proposals.set(scene,proposed);
    const layout = scene + (applied && plan.clusters ? 'B' : 'A');
    const queue = [p.planDigest,p.total,p.compiled,p.modules,p.entries,p.deferred,p.refused,p.bytes-p.codeBytes];
    if (queues.has(layout) && !same(queues.get(layout),queue))
      throw Error('Changed grouping during lowering');
    queues.set(layout,queue);
    if (batch !== undefined) {
      // Compare pre-assembly output across placements, independently of
      // module order and heap bases. Dropped fragments do not reach Rust.
      if (!digest(batch?.digest) || batch.fragments !== proof.claimed ||
          batch.inputBytes > proof.bytes || (proof.claimed === proof.fragments && batch.inputBytes !== proof.bytes) ||
          Object.keys(batch).some(k => !['digest','stages','fragments','changed','refused','inputBytes','outputBytes'].includes(k)))
        throw Error('Invalid batch input or receipt');
      checkLowering('rust',{...batch,pass:'batch',mode:'timing'},'batch');
      if (lowered.has(scene) && !same(lowered.get(scene),batch)) throw Error('Different batch output');
      lowered.set(scene,batch);
    }
    const key = layout + (batch ? 'batch' : 'cpp');
    const signature = [p.codeBytes,p.bytes];
    if (installed.has(key) && !same(installed.get(key),signature))
      throw Error('Different installed placement');
    installed.set(key,signature);
    const cpp = installed.get(layout+'cpp'), rust = installed.get(layout+'batch');
    if (cpp && rust && !(rust[0] < cpp[0] && rust[1] < cpp[1]))
      throw Error('Missing batched code reduction');
    return Object.fromEntries(totals.map(k => [k,plan[k]]));
  };
}

// Shared tradeoffs for every uninstrumented browser placement arm.
export function placementCosts(row, memory) {
  const {guest:g,preparation:{prepared:p}} = row;
  const {gameplay,warmup} = row.profile.continuity;
  const costs = {modules:p.modules,entries:p.entries,code:p.codeBytes,bytes:p.bytes,prep:p.ms,
    installMs:g.regions.installMs,runtimeCompiles:g.compiles,runtimeCompileMs:g.compileMs,
    maxMs:g.fieldMaxMs,drops:row.gpu.dropped,uncovered:row.profile.audio.uncoveredMs,
    warmupAudioMs:warmup.uncoveredMs,gameplayAudioMs:gameplay.uncoveredMs,
    rendererCpuSeconds:row.profile.browser.rendererCpu,startupBackingMiB:row.startupBackingMiB};
  if (memory) {
    if (!count(row.memory?.renderers) || !row.memory.renderers || !(row.memory.rssMiB > 0))
      throw Error('Missing renderer memory');
    costs.rendererRssMiB = row.memory.rssMiB;
  }
  if (Object.values(costs).some(n => !Number.isFinite(n) || n < 0))
    throw Error('Missing placement cost');
  return costs;
}

function comparison(profiles,design) {
  const compare = Object.fromEntries([...'ABCD'].map(id => [id,hostComparison()]));
  const guests = new Map(), record = replayHistory(), verify = placementEvidence(profiles);
  let browser, adapter;
  return (trial,row) => {
    const {scene,id,pass} = trial;
    const native = id === 'N';
    record(row,native);
    const g = native ? nativeGuest(row,trial) : row.guest;
    if (!guests.has(scene)) guests.set(scene,g);
    compareGuest(guests.get(scene),g);
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    if (![cpu,g.wallMs,g.guestSeconds,g.fieldP99Ms].every(n => Number.isFinite(n) && n > 0) ||
        cpu > g.wallMs+1 || 'outlineCounts' in row || 'privateExits' in row ||
        Object.keys(row).some(k => k.startsWith('rust')))
      throw Error('Invalid placement clock or diagnostics');
    const stats = {scene,id,pass,cpu:cpu/g.guestSeconds,guestSeconds:g.guestSeconds,
      wallMs:g.wallMs,speed:1000*g.guestSeconds/g.wallMs,fresh:g.newPresents,
      p99:g.fieldP99Ms,slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      if (adapter !== row.data.adapter) throw Error('Different native GPU');
      return stats;
    }
    browser ??= row.browser;
    if (row.browser !== browser || browser !== profiles[scene].browser || g.thread.all.cpuProfile !== undefined)
      throw Error('Changed browser or CPU sampler');
    compare[id](trial,row);
    const p = row.preparation.prepared;
    checkCompiler(p.regionCompiler);
    const plan = verify(trial,p);
    const costs = placementCosts(row,design === 'factorial');
    return {...stats,...costs,plan};
  };
}

function median(values) {
  if (!values.length || !values.every(Number.isFinite)) throw Error('Missing placement measurement');
  const sorted = values.toSorted((a,b) => a-b);
  return (sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)])/2;
}

// CPU is emulation-thread ms per guest second. Each order has its own
// native denominator. Give every selected scene equal aggregate weight.
export function scorePlacement(rows, cpus, selection) {
  const trials = schedule(cpus,selection);
  if (rows.length !== trials.length || trials.some(({scene,id,pass},i) => {
    const r = rows[i];
    return r.scene !== scene || r.id !== id || r.pass !== pass || !Number.isFinite(r.cpu) || r.cpu <= 0;
  })) throw Error('Incomplete or reordered placement timings');
  const results = scenes(selection).map(scene => {
    const orders = [1,2].map(pass => {
      const group = rows.filter(r => r.scene === scene && r.pass === pass);
      const {A:control,B:weighted,N:native} = Object.fromEntries(group.map(r => [r.id,r]));
      return {pass,order:group.map(r => r.id).join(''),control,weighted,native,
        controlRatio:control.cpu/native.cpu,weightedRatio:weighted.cpu/native.cpu,
        delta:weighted.cpu-control.cpu,cpuChangePercent:100*(weighted.cpu/control.cpu-1)};
    });
    const [a,b] = orders;
    return {scene,orders,meanRatio:{control:(a.controlRatio+b.controlRatio)/2,
      weighted:(a.weightedRatio+b.weightedRatio)/2},meanDelta:(a.delta+b.delta)/2,
      cpuChangePercent:(a.cpuChangePercent+b.cpuChangePercent)/2,
      controlChangePercent:100*(b.control.cpu/a.control.cpu-1),orderInteraction:b.delta-a.delta};
  });
  const pairs = results.flatMap(r => r.orders);
  const change = key => median(pairs.map(r => r.weighted[key]-r.control[key]));
  return {scenes:results,aggregate:{sceneCount:results.length,
    medianNativeMultiples:{control:median(results.map(r => r.meanRatio.control)),
      weighted:median(results.map(r => r.meanRatio.weighted))},
    medianCpuChangePercent:median(results.map(r => r.cpuChangePercent)),
    medianPairedChange:{speed:change('speed'),preparationMs:change('prep'),installedBytes:change('code'),
      queueBytes:change('bytes'),fieldP99Ms:change('p99'),slowFields:change('slow'),
      uncoveredAudioMs:change('uncovered'),warmupAudioMs:change('warmupAudioMs'),
      gameplayAudioMs:change('gameplayAudioMs'),dropped:change('drops')},
    sameFreshPictures:pairs.every(r => r.control.fresh === r.weighted.fresh)}};
}

const save = (path,bytes) => writeFileSync(path,bytes,{mode:0o600,flag:'wx'});

function read(path, expected) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077)
    throw Error('Expected private placement evidence');
  const bytes = readFileSync(path);
  if (expected !== undefined && hash(bytes) !== expected) throw Error('Changed placement evidence');
  return JSON.parse(bytes);
}

function checkProfiles({selection,cpus,siblings,build,recipes}, profiles) {
  checkCores(cpus,siblings);
  const selected = scenes(selection);
  if (!digest(build) || !same(Object.keys(recipes),selected) || !same(Object.keys(profiles),selected))
    throw Error('Invalid placement identity');
  for (const scene of selected) {
    const p = profiles[scene];
    if (p.scene !== scene || p.cpus !== cpus || !same(p.siblings,siblings) ||
        ![p.inputs,p.planDigest,recipes[scene]].every(digest) ||
        !Array.isArray(p.builds) || p.builds.length !== 2 || !p.builds.every(digest) ||
        !Array.isArray(p.owners) || !p.owners.length || !Array.isArray(p.edges) ||
        typeof p.browser !== 'string' || !p.browser)
      throw Error('Invalid placement training identity');
  }
}

// Restart an interrupted timing order in a fresh directory. Match the
// current build and every report first. A complete order is immutable.
// Diagnostics and the previous complete orders remain in sequence.
export function restartOrder(out,current,scheduleCalls,interrupted) {
  if (!existsSync(interrupted) || existsSync(out)) throw Error('Expected distinct study directories');
  const {trials,prior} = ledger(interrupted,current,scheduleCalls);
  const next = trials[prior.length];
  let keep = prior.length;
  if (next?.pass) {
    while (keep && trials[keep-1].pass === next.pass && trials[keep-1].scene === next.scene) --keep;
  }
  if (keep === prior.length) throw Error('No interrupted timing order');
  const fresh = ledger(out,current,scheduleCalls);
  for (let i=0;i<keep;++i) fresh.append(trials[i],prior[i]);
  return ledger(out,current,scheduleCalls);
}

// A valid prefix may be resumed with exactly the same build, inputs and
// regenerated training recipes. An uncommitted file makes the prefix dirty.
export function ledger(out, current, scheduleCalls) {
  const suite = join(out,'suite.json');
  let expected;
  if (current) {
    const {profiles,...options} = current;
    const recipes = Object.fromEntries(Object.entries(profiles).map(([s,p]) => [s,hash(JSON.stringify(p))]));
    expected = {...options,recipes};
    checkProfiles(expected,profiles);
    if (!existsSync(out)) {
      mkdirSync(out,{mode:0o700});
      for (const scene of scenes(expected.selection))
        save(join(out,recipeName(scene)),JSON.stringify(profiles[scene]));
      save(suite,JSON.stringify({identity:expected,reports:[]}));
    }
  }
  const dir = lstatSync(out);
  if (!dir.isDirectory() || dir.mode & 0o077) throw Error('Expected a private placement directory');
  const {identity,reports} = read(suite);
  if (expected && !same(identity,expected)) throw Error('Placement resume identity mismatch');
  const {selection,cpus,recipes,design} = identity;
  if (['placedCalls','registerSave','registerRestore','pairedCalls','gather','dispatch','registerRun','publicPair',
    'privateReturn','loadGroup','cumulativeLoad','endian','lanes','bias','scalar','dualDispatch'].includes(design) !== Boolean(scheduleCalls))
    throw Error('Unexpected placement design');
  const trials = scheduleCalls ? scheduleCalls(cpus,identity.repetitions,design,selection) : schedule(cpus,selection,design);
  const selected = scenes(selection);
  if (!Array.isArray(reports) || reports.length > trials.length ||
      (!current && reports.length !== trials.length) ||
      readdirSync(out).length !== 1+selected.length+reports.length)
    throw Error('Incomplete or dirty placement ledger');
  const profile = scene => resolve(out,recipeName(scene));
  const profiles = Object.fromEntries(selected.map(s => [s,read(profile(s),recipes[s])]));
  checkProfiles(identity,profiles);
  const stamp = hash(JSON.stringify(identity));
  const record = (trial,result) => ({stamp,...trial,result});
  const prior = reports.map((entry,i) => {
    const trial = trials[i];
    if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== trial.file || !digest(entry[1]))
      throw Error('Reordered placement ledger');
    const row = read(join(out,trial.file),entry[1]);
    if (!same(row,record(trial,row.result))) throw Error('Mismatched placement record');
    return row.result;
  });
  function append(trial,result) {
    if (!current || !same(trial,trials[reports.length])) throw Error('Unexpected placement trial');
    const bytes = JSON.stringify(record(trial,result));
    save(join(out,trial.file),bytes);
    reports.push([trial.file,hash(bytes)]);
    const temp = join(out,'suite.next');
    save(temp,JSON.stringify({identity,reports}));
    renameSync(temp,suite);
  }
  return {identity,profiles,trials,prior,append,profile};
}

class StudyError extends Error {
  constructor(trial,stage,cause) {
    super('Placement study failed at ' + trial.file + ' during ' + stage,{cause});
  }
}

function replay({trials,profiles,prior,identity}) {
  const verify = comparison(profiles,identity.design);
  const rows = prior.map((row,i) => {
    try { return verify(trials[i],row); }
    catch (error) { throw new StudyError(trials[i],'replay validation',error); }
  });
  return {verify,rows};
}

// Require both launch orders and the complete ledger, including native.
export function placementReference(directory,scene,combined = false) {
  return matchReference(verifiedStudy(directory),directory,scene,combined);
}

export async function profilePlacement(directory,name,scene,inputs,view,select) {
  const {recordPlacement} = await import('../desktop/machine/placement-replay.mjs');
  return recordPlacement(placementReference(directory,scene,true),name,scene,inputs,view,select);
}

export function verifiedStudy(out) {
  const study = ledger(out);
  const {cpus,selection} = study.identity;
  const {rows} = replay(study);
  const score = study.identity.design === 'factorial'
    ? scoreFactorial(rows,study.trials) : scorePlacement(rows,cpus,selection);
  return {study,score};
}

export function checkStudy(out) {
  return verifiedStudy(out).score;
}

// Repeat preparation only. Reconcile the unit audit with the original
// two queue identities and original translation proof, even when the
// diagnostic code was added after a study concluded.
const validTables = proof => digest(proof?.digest) && count(proof.fres) && count(proof.frsqrte);

export function verifyAudit(measured,observed) {
  const {audit,proof,outputTables,...proposal} = observed.placement ?? {};
  const {tables,...original} = proof ?? {};
  if (!same(measured.placement,{...proposal,proof:original}) ||
      !validTables(tables) || (proposal.batch ? !validTables(outputTables) ||
        (!(outputTables.fres || outputTables.frsqrte) && outputTables.digest !== proposal.batch.digest)
        : outputTables !== undefined) ||
      !['planDigest','modules','entries','total','compiled','deferred','codeBytes','bytes']
        .every(k => measured[k] === observed[k]) ||
      !audit || !['continuations','cpuUs','gained','lost','indirectGained','indirectLost']
        .every(k => count(audit[k])) ||
      audit.net !== audit.gained+audit.indirectGained-audit.lost-audit.indirectLost)
    throw Error('Inconsistent placement audit');
  return {...audit,tables};
}

async function audit(out,inputs) {
  if (process.env.DOLPHIN_LINUX_GPU !== '1') throw Error('Expected hardware GPU');
  const {study} = verifiedStudy(out);
  const {profiles,trials,identity,prior} = study;
  const sources = fixtures(inputs);
  const current = build('placement');
  const evidence = {}, lowered = {};
  for (const [i,trial] of trials.entries()) {
    const {scene,id,pass} = trial;
    if (pass !== 1 || id === 'N') continue;
    const profile = profiles[scene], path = study.profile(scene);
    function validate() {
      const paths = sources.get(scene)();
      read(path,identity.recipes[scene]);
      if (hash(JSON.stringify(paths.map(snapshot))) !== profile.inputs || build('placement') !== current)
        throw Error('Changed placement audit input');
      return paths;
    }
    try {
      const {browser,prepared} = await execute(trial,validate(),path,true);
      validate();
      checkCompiler(prepared.regionCompiler);
      const counters = verifyAudit(prior[i].preparation.prepared,prepared);
      if (browser !== profile.browser || (evidence[scene] && !same(evidence[scene],counters)))
        throw Error('Changed placement audit');
      evidence[scene] = counters;
      if (batchArm(id)) {
        const {outputTables} = prepared.placement;
        if (lowered[scene] && !same(lowered[scene],outputTables))
          throw Error('Changed lowered comparison');
        lowered[scene] = outputTables;
      }
      console.error('Verified',scene,id,JSON.stringify(counters));
    } catch (error) {
      throw new StudyError(trial,'placement audit',error);
    }
  }
  return {measured:identity.build,diagnostic:current,recipes:identity.recipes,evidence,
    ...(identity.design === 'factorial' && {lowered,worker:hash(readFileSync(workerPath))})};
}

async function run(design,out,inputs,cpus,training,selection = 'all') {
  if (process.env.DOLPHIN_LINUX_GPU !== '1') throw Error('Expected hardware GPU');
  const selected = scenes(selection);
  parseCpus(cpus,4);
  const sources = fixtures(inputs);
  const profiles = Object.fromEntries(selected.map(scene => [scene,placementProfile(training,scene)]));
  function source(scene) {
    const paths = sources.get(scene)();
    // Match record.mjs, including the order of disc and checkpoint snapshots.
    if (hash(JSON.stringify(paths.map(snapshot))) !== profiles[scene].inputs)
      throw Error('Different placement training inputs');
    return paths;
  }
  selected.forEach(source);
  const study = ledger(out,{...(design === 'factorial' && {design}),selection,cpus,
    siblings:topology(cpus),build:build('placement'),profiles});
  const {verify,rows} = replay(study);
  const {trials,identity} = study;
  for (const trial of trials.slice(rows.length)) {
    const {scene} = trial;
    const path = study.profile(scene);
    let stage = 'input validation';
    try {
      read(path,identity.recipes[scene]);
      const paths = source(scene);
      stage = 'execution';
      const result = await execute(trial,paths,path);
      stage = 'build and input verification';
      source(scene);
      read(path,identity.recipes[scene]);
      if (build('placement') !== identity.build) throw Error('Changed placement build');
      stage = 'result validation';
      const summary = verify(trial,result);
      stage = 'saving evidence';
      study.append(trial,result);
      rows.push(summary);
      console.error(rows.length + '/' + trials.length,trial.file,JSON.stringify(summary));
    } catch (error) {
      throw new StudyError(trial,stage,error);
    }
  }
  return checkStudy(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,out,...args] = process.argv.slice(2);
  try {
    if (['run','factorial'].includes(cmd) && out && [3,4].includes(args.length))
      console.log(JSON.stringify(await withMeasurement(() => run(cmd,out,...args))));
    else if (cmd === 'audit' && out && args.length === 1)
      console.log(JSON.stringify(await withMeasurement(() => audit(out,...args))));
    else if (['profile','costs','returns'].includes(cmd) && out && args.length === (cmd === 'profile' ? 3 : 2)) {
      const [name,scene,inputs] = args;
      const execute = () => profilePlacement(out,name,scene,inputs,cmd === 'returns' ? cmd : 'costs');
      console.log(JSON.stringify(await (inputs ? withMeasurement(execute) : execute())));
    }
    else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(checkStudy(out)));
    else throw Error('Invalid command');
  } catch (error) {
    console.error(error instanceof StudyError ? error.message :
      'Placement study failed. Expected run|factorial DIR INPUTS CPUS TRAINING_DIR [SCENES|all], audit DIR INPUTS, check DIR, profile DIR NAME SCENE INPUTS or costs|returns DIR NAME SCENE');
    process.exitCode = 1;
  }
}
