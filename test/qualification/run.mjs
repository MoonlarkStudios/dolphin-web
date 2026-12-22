// SPDX-License-Identifier: GPL-2.0-or-later
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,rmdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {labPlacement,placementPair} from './romd/placement-input.mjs';
import {dispatchInput} from './dispatch-input.mjs';
import {profiles} from './hardware/index.mjs';
import {steeringPlan} from './romd/steering.mjs';
import {directSelection} from './romd/direct-input.mjs';
import {enduranceTable} from './endurance.mjs';
import {examine} from './records.mjs';
import {withMeasurement} from '../measurement.mjs';

const usesPlacement = variant => ['placement','combined','dispatch'].includes(variant);

export function schedule(level,variant,seconds,profile,option) {
  if (level === 'startup') {
    if (seconds !== 3 || profile !== undefined || option !== undefined ||
        !['release','baseline','rust','pair'].includes(variant)) throw Error('Invalid startup diagnostic');
    const variants = variant === 'pair' ? ['baseline','rust'] : [variant];
    return variants.map(variant => ({variant,profile:'reference',motion:false}));
  }
  if (option === '--compare-warmup') {
    if (level !== 'compatibility' || variant !== 'baseline' || seconds !== 30 || !Object.hasOwn(profiles,profile))
      throw Error('Expected a 30 s baseline warmup diagnostic with one hardware profile');
    return ['unavailable','normal','normal','unavailable'].map(warmup =>
      ({profile,variant,warmup,motion:false}));
  }
  if (['--trace-pictures','--profile-pictures','--compare-lazy'].includes(option)) {
    if (level !== 'compatibility' || variant !== 'release' || seconds !== 30 || profile !== 'reference')
      throw Error('Expected a 30 s reference release picture diagnostic');
    if (option === '--compare-lazy')
      return ['default','eager','eager','default'].map(compilation =>
        ({profile,variant,pictures:'profile',compilation,motion:false}));
    const modes = option === '--trace-pictures' ? [false,true,true,false] : [true,'profile','profile',true];
    return modes.map(pictures => ({profile,variant,pictures,motion:false}));
  }
  if (option === '--compare-steering') {
    if (level !== 'compatibility' || variant !== 'baseline' || seconds !== 20 ||
        !Object.hasOwn(profiles,profile)) throw Error('Expected a 20 s baseline steering diagnostic');
    return steeringPlan().map(steering => ({profile,variant,steering,motion:false}));
  }
  if (option !== undefined) {
    if (level !== 'compatibility' || (!usesPlacement(variant) && !['pair','assembly'].includes(variant)) ||
        (usesPlacement(variant) && option !== '--no-motion') ||
        !profile || !['--compare-motion','--no-motion'].includes(option))
      throw Error('Expected a presentation comparison on one profile');
    const plan = schedule(level,variant,seconds,profile);
    if (option === '--no-motion') return plan.map(arm => ({...arm,motion:false}));
    // Each backend and each sampling mode have equal mean launch position.
    // Reverse both the order and sampling within each matched four-way set.
    const half = plan.map((arm,i) => ({...arm,motion:i % 2 === 0}));
    return [...half,...half.toReversed()];
  }
  if (profile !== undefined && (level !== 'compatibility' || !Object.hasOwn(profiles,profile)))
    throw Error('Expected a compatibility profile');
  if (usesPlacement(variant)) {
    if (!Number.isSafeInteger(seconds) || seconds < 20 || seconds > 300 ||
        !(level === 'performance' || (level === 'compatibility' && profile)))
      throw Error('Expected a placement comparison');
    if (variant === 'dispatch') return ['control','timing','timing','control'].map(exit =>
      ({profile:profile ?? 'reference',variant:'rust',apply:true,exit}));
    return [false,true,true,false].map(apply => ({profile:profile ?? 'reference',
      variant:variant === 'combined' && apply ? 'rust' : 'baseline',apply}));
  }
  const compareQuality = level === 'compatibility' && ['pair','assembly'].includes(variant) && profile !== undefined;
  const compareAssembly = level === 'performance' && variant === 'assembly';
  const runtime = compareQuality || compareAssembly || ['release','baseline','rust'].includes(variant);
  if (!runtime || !Number.isSafeInteger(seconds) || seconds<5 || seconds>86400)
    throw Error('Invalid runtime or window');
  if (level === 'performance' || compareQuality) {
    if ((!compareQuality && !compareAssembly && variant !== 'rust') || seconds < 20 || seconds > 300)
      throw Error('Expected a 20–300 second compiler or assembly comparison');
    const control = variant === 'assembly' ? 'rust-inline' : 'baseline';
    return [control,'rust','rust',control].map(variant => ({profile:profile ?? 'reference',variant}));
  }
  if (level === 'compatibility' && seconds <= 300)
    return (profile ? [profile] : Object.keys(profiles)).map(profile => ({profile,variant}));
  if ((level === 'endurance' && [900,1800,3600,28800].includes(seconds)) ||
      (level === 'smoke' && seconds<=120) || (level === 'release' && variant === 'release' && seconds<=300))
    return [{profile:'reference',variant}];
  throw Error('Invalid qualification level or window');
}

// A second package publication must not silently change the pair. The
// assembly control is a projection of the pinned descriptor. Compare its
// selection to exactly that projection, including both immutable hashes.
export function verifySelection(request,selection,active,descriptor) {
  if (selection.variant !== active.variant || active.diagnostics !== selection.diagnostics)
    throw Error('Selection changed during activation');
  if (request === 'release') {
    if (active.variant !== 'release' || active.pair) throw Error('Unexpected release selection');
    return {};
  }
  const {assembly,inline,...base} = descriptor;
  const control = request === 'rust-inline';
  const expected = control ? {...base,rust:inline} : descriptor;
  if (active.variant !== (control ? 'rust' : request) ||
      (control && (!inline || assembly !== 'worker' || inline.directory === base.rust.directory)) ||
      selection.identity !== expected[active.variant]?.manifestSha256 ||
      JSON.stringify(active.pair) !== JSON.stringify(expected))
    throw Error('Runtime pair changed');
  if (expected.direct) return directSelection(expected,active.variant);
  if (active.variant === 'rust') return {worker:expected.worker.sha256,assembly:expected.assembly ?? 'inline'};
  return {};
}

const script = fileURLToPath(import.meta.url);
function child(config) {
  return new Promise((accept,reject) => {
    // taskset applies before Node creates any helper threads.
    const proc = fork(script,[],{execPath:'taskset',execArgv:['-c',config.cpus,process.execPath],
      stdio:['ignore','ignore','ignore','ipc']});
    // Only signal the child we launched. Disconnected contender processes
    // have independent parent-loss cleanup. Leave unrelated sessions alone.
    const cancel = () => proc.kill('SIGTERM');
    process.once('SIGTERM',cancel);
    process.once('SIGINT',cancel);
    proc.once('close',() => {
      process.off('SIGTERM',cancel);
      process.off('SIGINT',cancel);
    });
    let reply;
    proc.on('message',message => {
      if (message.progress) {
        const metrics = ['progress','speed','changes','fresh','gap'].map(
          key => Number.isFinite(message[key]) ? Number(message[key].toFixed(1)) : '-');
        console.log('Minute / guest % / moves / fresh Hz / gap ms',...metrics);
      } else reply = message;
    });
    proc.on('error',() => reject(Error('Cannot start isolated browser task')));
    proc.on('exit',code => {
      if (!code && reply?.result) accept(reply.result);
      else reject(Error(reply?.error ?? 'Browser task stopped'));
    });
    proc.send(config);
  });
}

function publish(file,bytes) {
  const tmp = file+'.'+randomUUID();
  writeFileSync(tmp,bytes,{flag:'wx',mode:0o600});
  renameSync(tmp,file);
}

async function suite([level,variant='release',duration,profile,option,...extra]) {
  if (extra.length) throw Error('Unexpected qualification arguments');
  const startup = level === 'startup';
  const seconds = Number(duration ?? (startup ? 3 : 15));
  if (!startup && (process.env.QUAL_DEMO !== undefined || process.env.QUAL_TITLE !== undefined))
    throw Error('Alternate fixtures are only supported by the startup diagnostic');
  const plan = schedule(level,variant,seconds,profile,option);
  const diagnostics = level !== 'performance';
  const dispatch = variant === 'dispatch';
  const {BENCH_PLACEMENT_STUDY:reference,BENCH_PLACEMENT_SCENE:scene} = process.env;
  const recipe = usesPlacement(variant)
    ? labPlacement(reference,scene,variant === 'combined' || dispatch)
    : null;
  const targets = dispatch && await dispatchInput(process.env.BENCH_DISPATCH_STUDY,reference,scene);
  const root = realpathSync(process.env.ROMD_ROOT);
  const lab = realpathSync(process.env.ROMD_DOLPHIN_LAB);
  const tools = join(root,'web/tools/emulatorjs');
  const {selectRuntime} = await import(pathToFileURL(join(tools,'lab.mjs')));
  const pin = JSON.parse(readFileSync(join(tools,'pin.json')));
  const path = join(lab,'active.json');
  const lock = join(lab,'.qualifying');
  const before = readFileSync(path);
  const output = resolve('test-results/qualification');
  mkdirSync(output,{recursive:true,mode:0o700});
  const suite = randomUUID(), rows = [];
  let pinnedPair;
  mkdirSync(lock,{mode:0o700});
  let directory, current = before;
  try {
    directory = mkdtempSync(join(output,'.profile-'));
    async function run({profile,variant,steering,pictures,compilation,warmup,motion = diagnostics,apply = false,exit},seed) {
      const cpus = profiles[profile].cores === 4 ? process.env.QUAL_CORES_4 ?? '8-11' : process.env.QUAL_CORES_2 ?? '8-9';
      if (!readFileSync(path).equals(current)) throw Error('Selection changed during the suite');
      if (variant !== 'release')
        pinnedPair ??= JSON.parse(readFileSync(join(lab,'qualification.json')));
      if (variant !== 'release' && !!recipe !== (pinnedPair.placement === true))
        throw Error('Placement requires a dedicated lab');
      if (recipe?.combined && (pinnedPair.assembly || pinnedPair.inline ||
          pinnedPair.worker?.sha256 !== recipe.worker))
        throw Error('Combined placement requires the audited inline worker');
      const placement = recipe ? {...recipe,apply,
        ...(exit && {baselineIdentity:pinnedPair.baseline.manifestSha256,exit:{mode:exit,...targets}}),
        ...(recipe.combined && {pairDigest:placementPair(pinnedPair.baseline.manifestSha256,
          pinnedPair.rust.manifestSha256,pinnedPair.worker.sha256)})
      } : undefined;
      const start = performance.now();
      const selection = selectRuntime(lab,pin,variant,diagnostics);
      const selectMs = performance.now()-start;
      current = readFileSync(path);
      const {worker,assembly,direct} = verifySelection(variant,selection,JSON.parse(current),pinnedPair);
      console.log(startup ? 'Startup' : seed ? 'Checkpoint' : 'Playback',exit ?? (apply ? (recipe.combined ? 'combined' : 'weighted') : variant),profile,steering ?? (motion ? 'canvas' : 'no canvas'));
      const browserDir = startup ? mkdtempSync(join(directory,'launch-')) : directory;
      const result = await child({...selection,placement,direct,worker,assembly,steering,pictures,compilation,warmup,
        motion,profile,cpus,root,directory:browserDir,seed,level,seconds:seed ? 5 : seconds});
      if (!!result.pipeline !== !!pictures || !!result.pipeline?.stacks !== (pictures === 'profile') ||
          !!result.pipeline?.compiler !== (pictures === 'profile') || result.pipeline?.compilation !== compilation)
        throw Error('Qualification failed at picture trace');
      if (result.warmup?.mode !== warmup) throw Error('Qualification failed at region warmup');
      if (!readFileSync(path).equals(current)) throw Error('Selection changed during playback');
      const record = {schemaVersion:1,suite,level:seed ? 'smoke' : level,...selection,worker,assembly,motionEnabled:motion,profile,selectMs,seconds:seed ? 5 : seconds,
        position:seed ? -1 : rows.length,...result};
      if (startup) {
        const {mode,before,after} = result;
        const delta = k => before[k] === null || after[k] === null ? '-' : after[k]-before[k];
        console.log('Mode / regions / compiler / changed / frames / chains',mode,after.regionState,
          after.compilerState,after.direct?.changed ?? '-',delta('frames'),delta('chained'));
        rows.push(record);
        publish(join(output,suite+'.startup.json'),JSON.stringify(rows,null,2));
        return;
      }
      const {report,hardware} = result;
      if (exit && result.placement?.exit?.mode !== exit)
        throw Error('Qualification failed at dispatch guard');
      if (exit === 'verify') {
        const {visits,hits} = result.placement.exit;
        if (!Number.isSafeInteger(visits) || !Number.isSafeInteger(hits) || hits <= 0 || hits > visits ||
            result.cpuPerGuestSecond != null || result.cpuMs != null)
          throw Error('Qualification failed at dispatch verification');
        console.log('Verified guard hits / visits',hits,visits);
        publish(join(output,suite+'.verify.json'),JSON.stringify([{...record,position:-2}],null,2));
        return;
      }
      const long = record.level === 'endurance';
      console.log('Launch / ready / restore ms',...[result.launchMs,result.readyMs,result.restoreMs].map(Math.round),
        'worker %',hardware.before.percent.toFixed(1),hardware.after.percent.toFixed(1),
        long ? 'last minute guest %' : 'guest %',report.guest.speedPercent.toFixed(1),
        'CPU ms/guest s',result.cpuPerGuestSecond?.toFixed(1) ?? result.clockIssue,
        long ? 'last minute motion' : 'motion',report.motion?.changes ?? 'off');
      if (seed) publish(join(output,suite+'.seed.json'),JSON.stringify([record],null,2));
      else {
        if (pictures || warmup) examine(record);
        rows.push(record);
        publish(join(output,suite+'.json'),JSON.stringify(rows,null,2));
        if (long) console.log(enduranceTable([examine(record)]).join('\n'));
      }
    }
    console.log('Suite',suite);
    // Cross-version smoke loads the approved release's slot. Comparisons
    // use the same linked core for checkpoint creation and both arms.
    const seedVariant = level === 'smoke' ? 'release' : dispatch ? 'baseline' : plan[0].variant;
    if (!startup) await run({profile:'reference',variant:seedVariant},true);
    if (dispatch) await run({...plan[0],exit:'verify'},false);
    for (const item of plan) await run(item,false);
  } finally {
    try {
      if (readFileSync(path).equals(current)) publish(path,before);
    } finally {
      try {
        if (directory) rmSync(directory,{recursive:true,force:true});
      } finally { rmdirSync(lock); }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  process.umask(0o077);
  if (process.send) {
    process.once('message',async config => {
      try {
        const {play} = await import('./romd/play.mjs');
        process.send({result:await play(config)});
      } catch (e) {
        const safe = /^(?:(?:ROMD qualification|Qualification) failed at [a-zA-Z -]+|Unexpected benchmark thread affinity \([0-9, -]+expected [0-9, -]+\)|Insufficient browser worker observations|Hardware acceleration unavailable|Invalid CPU list|Wrong number of selected CPUs|Expected distinct physical cores)$/;
        const at = e.stack?.match(/play\.mjs:(\d+)/)?.[1];
        process.send({error:safe.test(e.message) ? e.message : 'Playback failed at line '+(at ?? 'unknown')});
      } finally { process.disconnect(); }
    });
  } else {
    await withMeasurement(() => suite(process.argv.slice(2)));
  }
}
