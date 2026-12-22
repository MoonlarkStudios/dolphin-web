// SPDX-License-Identifier: GPL-2.0-or-later
// One-scene call pilot. Every cell launches a fresh process. Keep the
// recipe and raw reports private and never time a counter-instrumented arm.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {hostComparison} from '../compare-hosts.mjs';
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {checkCores, nativeGuest, nativeReplay, topology} from '../desktop/matched-hosts.mjs';
import {compareGuest} from '../guest.mjs';
import {fixtures, playbackEnv, snapshot} from '../playback-suite.mjs';
import {checkBranchRecipe} from './branch-check.js';
import {chainCounts, validGrowth} from './chain-study.mjs';
import {build, checkBlockInputs, checkBlockProbes, checkCompiler, checkLowering} from './gameplay.mjs';

const worker = 'emulatorjs-worker';
const cadences = new Map(playbackScenes);
const parentVariants = {A:'parentOriginal',B:'parentJoint',T:'parentTriple',
  L:'parentInline',Q:'parentInline',M:'parentLive',P:'parentLive'};
const frameVariants = {T:'parentTriple',L:'parentInline',Q:'parentInline',R:'parentFrame',U:'parentFrame'};
const framePlan = plan => plan === 'frame' || plan === 'frameRepeat';
const parentPlan = plan => plan === 'parent' || plan === 'parentRepeat' || framePlan(plan);
const leafVariants = {A:'leafOriginal',B:'leafJoint',Q:'leafInline',L:'leafInline'};
const leafPlan = plan => plan === 'leaf' || plan === 'leafRepeat';
const branchVariants = {A:'branchOriginal', S:'branchSolo', B:'branchJoint'};
const branchPlan = plan => plan === 'branches' || plan === 'branchesRepeat';
const usesScene = plan => branchPlan(plan) || leafPlan(plan) || parentPlan(plan);
const variants = {A:'callOriginal', B:'callMaterialized', S:'callSolo', T:'callThrough',
  M:'callMaterialized', L:'callLive', R:'callReuse',
  P:'callMaterialized', Q:'callLive', U:'callReuse',
  H:'callMaterialized', F:'callLive', X:'callLive'};
const probeOf = {M:'P', L:'Q', R:'U', F:'X'};
const mode = id => ['A','B','S','T','H'].includes(id) ? 'control' : probeOf[id] ? 'timing' : 'hits';
const chainMode = {A:'control', B:'control', L:'control', Q:'control', H:'timing', F:'timing', X:'hits'};
const growthArm = {control:'A', timing:'B', hits:'P'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
const save = (path, bytes) => writeFileSync(path, bytes, {mode:0o600, flag:'wx'});
const map = (keys, f) => Object.fromEntries(keys.map(k => [k,f(k)]));

function studyScene(plan, selected) {
  if (usesScene(plan)) {
    if (!cadences.has(selected)) throw Error('Invalid branch scene');
    return selected;
  }
  if (selected !== undefined && selected !== 'E') throw Error('Invalid call scene');
  return 'E';
}

function trialOrder(plan) {
  if (plan === 'placement' || branchPlan(plan)) {
    const order = [...(plan === 'placement' ? 'ATNSB' : plan === 'branches' ? 'ASNB' : 'SBAN')];
    return [order,order.toReversed()].flatMap((ids,i) => ids.map(id => ({id,pass:i+1})));
  }
  if (leafPlan(plan)) {
    const order = [...(plan === 'leaf' ? 'ABNL' : 'BLAN')];
    return [['Q',...order],order.toReversed()].flatMap((ids,i) => ids.map(id => ({id,pass:i+1})));
  }
  const orders = {parent:'ABTNLM',parentRepeat:'TABMLN',frame:'TLNR',frameRepeat:'LRTN',
    pilot:'ABNML', repeat:'MALNB', reuse:'BLNR', compose:'ABHNLF'};
  if (typeof plan !== 'string' || !Object.hasOwn(orders,plan)) throw Error('Invalid call schedule');
  const order = [...orders[plan]];
  const probes = plan === 'compose' ? ['Q','X'] : plan === 'reuse' || framePlan(plan) ? ['Q','U'] : ['P','Q'];
  return [[...probes,...order],order.toReversed()].flatMap((ids, i) => ids.map(id => ({id,pass:i+1})));
}

export function schedule(cpus, plan = 'pilot', selected) {
  parseCpus(cpus, 4);
  const scene = studyScene(plan,selected), cadence = cadences.get(scene);
  return trialOrder(plan).map(({id,pass}) => ({scene, cadence, pass, cpus, id, arm:'continue',
    ...(parentPlan(plan) && id !== 'N' && {branchPass:(framePlan(plan) ? frameVariants : parentVariants)[id]}),
    ...(leafPlan(plan) && id !== 'N' && {branchPass:leafVariants[id]}),
    ...(branchPlan(plan) && id !== 'N' && {branchPass:branchVariants[id]}),
    ...(plan === 'compose' && id !== 'N' && {chain:chainMode[id]}),
    refill:'normal', target:id === 'N' ? 'desktop' : worker, file:[scene,pass,id].join('-') + '.json'}));
}

export function execute({id,cpus,branchPass,chain}, paths, recipe) {
  if (id === 'N') return nativeReplay({...process.env, GAMECUBE_DISC:paths[0], GAMECUBE_STATE:paths[1]}, cpus);
  const env = {...playbackEnv(process.env, 'continue', ...paths), BENCH_SCHEDULER:'1',
    BENCH_REFILL:'normal', BENCH_GPR_PLAN:'1', BENCH_RUST_REGIONS:mode(id),
    BENCH_RUST_PASS:branchPass ?? variants[id], BENCH_CALL_RECIPE:recipe,
    ...(chain && {BENCH_CALL_CHAIN:chain})};
  return JSON.parse(execFileSync('taskset', ['-c', cpus, process.execPath, 'test/benchmark.mjs', worker],
    {env, timeout:600000, stdio:['ignore','pipe','pipe']}));
}

// The continuation and hot markers are read independently. At either
// window boundary one invocation can be between them.
export function checkHits({rustCall, rustHits}) {
  const {hot, second, continuation, fallback} = rustCall ?? {};
  if (!rustCall || Object.keys(rustCall).length !== 4 ||
      ![hot,second,continuation,fallback,rustHits].every(count) ||
      !hot || hot + fallback !== rustHits || second > hot || Math.abs(continuation - hot) > 1)
    throw Error('Invalid call probes');
  return {hot,second,continuation,fallback};
}

// The public body is measured before marker insertion. Its length and
// digest must change, while the private C++ caller size and the queue
// metadata stay fixed. Compare installed lengths only on the uninstrumented arms.
function checkReuse(id, p, prior, installed) {
  if (!['Q','U','B','L','R'].includes(id) || !p.call.grouped || p.chainStub !== undefined ||
      (prior && (!same(prior.call,p.call) || prior.bytes-prior.codeBytes !== p.bytes-p.codeBytes)))
    throw Error('Changed reuse placement');
  if (id === 'B') {
    if (p.rust !== undefined) throw Error('Changed reuse control');
    return;
  }
  const r = p.rust;
  if (r?.pass !== variants[id] || r.mode !== mode(id)) throw Error('Wrong reuse lowering');
  if (id !== 'R' && id !== 'U') return;
  const [code,,live] = installed.get(id === 'R' ? 'L' : 'Q') ?? [];
  const saved = live?.publicBytes - r.publicBytes;
  if (!count(saved) || !saved || live.digest === r.digest ||
      !same({...live,pass:r.pass,digest:r.digest,publicBytes:r.publicBytes,
        outputBytes:live.outputBytes-saved},r))
    throw Error('Missing shorter reuse body');
  // Only one body and its enclosing code section can shrink their length
  // fields. The public body is bounded to 4 KiB by checkLowering.
  if (id === 'R' && (code-p.codeBytes < saved || code-p.codeBytes > saved+2))
    throw Error('Inconsistent installed reuse size');
}

// The grouped C++ helpers remain imported through the live caller's
// private fallback. CHAIN therefore has the same index in both versions
// of each module. The original grouping can have different indices.
function composition() {
  const stubs = new Map(), sizes = new Map();
  let core, helper;
  return (id, p, prior) => {
    const s = p.chainStub;
    if (!Object.hasOwn(chainMode,id) || s?.mode !== chainMode[id] || Object.keys(s).length !== 7 ||
        ![s.core,s.helper,s.stub].every(digest) || (core && (core !== s.core || helper !== s.helper)) ||
        ![s.modules,s.bytes,s.added,p.bytes].every(count) || s.modules < 1 ||
        s.modules !== p.modules || s.bytes !== p.codeBytes || p.bytes <= s.bytes ||
        s.added >= s.bytes || !validGrowth(growthArm[s.mode],s))
      throw Error('Invalid composed chain assembly');
    if (prior && (!same(prior.call,p.call) || prior.bytes-prior.codeBytes !== p.bytes-p.codeBytes))
      throw Error('Changed composed queue');
    const key = id === 'A' ? 'original' : s.mode;
    if ((stubs.has(key) && stubs.get(key).stub !== s.stub) ||
        [...stubs.values()].some(other => other.mode !== s.mode && other.stub === s.stub))
      throw Error('Changed composed chain stub');
    if (mode(id) === 'control') {
      if (p.rust !== undefined) throw Error('Changed composed control');
    } else if (p.rust?.pass !== 'callLive' || p.rust.mode !== mode(id) ||
        (id !== 'Q' && !same({...prior?.rust,mode:mode(id)},p.rust))) {
      throw Error('Changed composed caller');
    }
    // Remove only the stub and length-field growth. The two probe runs
    // retain their four call markers, which are checked against L and F.
    const base = ({H:'B', F:'L', X:'Q'})[id] ?? id;
    const original = s.bytes - s.added;
    if ((base !== id || sizes.has(base)) && sizes.get(base) !== original)
      throw Error('Different composed module size');
    if (base === 'L' && !(original >= sizes.get('B') + p.rust.publicBytes))
      throw Error('Missing installed live caller');
    stubs.set(key,s);
    sizes.set(base,original);
    core ??= s.core;
    helper ??= s.helper;
  };
}

// Agreement within each original grouping is stricter than across
// groupings. A normalized inventory binds the original source across both.
export function callEvidence(recipe, branch, plan = 'pilot') {
  const plans = new Map(), probes = new Map(), installed = new Map();
  const compose = plan === 'compose' && composition();
  const code = p => p.codeBytes - (compose ? p.chainStub.added : 0);
  let inventory;
  return (id, p, row) => {
    const singletons = id === 'S';
    const grouped = id !== 'A' && !singletons;
    const parent = parentPlan(plan);
    const frame = framePlan(plan);
    const triple = parent && (frame || ['T','L','Q'].includes(id));
    const placement = singletons ? 'solo' : triple ? 'triple' : grouped ? 'joint' : 'original';
    const prior = plans.get(placement);
    const b = p.call;
    if (!Object.hasOwn(variants,id) || !digest(recipe) || !digest(b?.inventory) ||
        b.recipe !== recipe || b.grouped !== grouped || !digest(p.planDigest) ||
        b.singletons !== (singletons ? true : undefined) ||
        b.redirects !== (!parent && id === 'T' ? 2 : undefined) ||
        (inventory !== undefined && b.inventory !== inventory))
      throw Error('Different call recipe or source inventory');
    inventory = b.inventory;
    checkBlockInputs(p, prior?.blockInputs);
    if (compose) compose(id,p,prior);
    else if (p.chainStub !== undefined || ['H','X','F'].includes(id))
      throw Error('Unexpected chain assembly');
    if (id !== 'X' && 'rustChain' in row) throw Error('Unexpected chain counters');
    if (plan === 'reuse' || plan === true) checkReuse(id,p,prior,installed);
    if (parent) {
      const passes = frame ? frameVariants : parentVariants;
      if (!Object.hasOwn(passes,id) || branch.owners !== 3 || branch.originalLocal !== 0 ||
          (mode(id) === 'control' ? p.rust !== undefined : p.rust?.pass !== passes[id]) ||
          b.edges !== 1 || branch.edges !== 1 || b.local !== Number(triple) || b.triple !== triple ||
          (prior && !same(b,prior.call)) || p.blockInputs.captured < 3)
        throw Error('Invalid parent receipt');
    } else if (leafPlan(plan)) {
      if (!Object.hasOwn(leafVariants,id) || branch.owners !== 2 || branch.originalLocal !== 0 ||
          b.edges !== branch.edges || b.local !== (grouped ? b.edges : 0) ||
          (prior && !same(b,prior.call)) || (p.rust && p.rust.blocks !== b.edges) ||
          p.blockInputs.captured < 2 || p.modules !== (plans.values().next().value?.modules ?? p.modules))
        throw Error('Invalid guarded leaf placement');
    } else if (branch) {
      const local = grouped ? branch.edges : singletons ? 0 : branch.originalLocal;
      const extra = b.others !== undefined || b.otherLocal !== undefined;
      if (!Object.hasOwn(branchVariants,id) || p.rust !== undefined ||
          b.edges !== branch.edges || b.local !== local || (prior && !same(b,prior.call)) ||
          (extra && (!count(b.others) || !count(b.otherLocal) || b.otherLocal > b.others)) ||
          p.blockInputs.captured < branch.owners || p.entries < branch.owners)
        throw Error('Invalid branch ownership or edge placement');
    }
    if (prior && ['planDigest','entries','modules','compiled','total','deferred','refused']
      .some(k => prior[k] !== p[k])) throw Error('Changed call grouping');
    for (const [key,other] of plans) {
      if (key === placement) continue;
      if (p.planDigest === other.planDigest || p.blockInputs.digest === other.blockInputs.digest ||
          ['entries','deferred','refused'].some(k => p[k] !== other[k]) ||
          ['fragments','captured','bytes'].some(k => p.blockInputs[k] !== other.blockInputs[k]))
        throw Error('Invalid call grouping');
      const extra = (branch?.owners ?? 2) - 1;
      if (parent && p.modules - Number(grouped) !== other.modules - Number(key !== 'original'))
        throw Error('Unexpected parent group count');
      if (!parent && key !== 'original' && placement !== 'original' &&
          p.modules !== other.modules + (singletons ? extra : -extra)) throw Error('Invalid singleton count');
    }
    if (!prior) plans.set(placement, p);
    const signature = [p.codeBytes, p.bytes, p.rust, p.chainStub];
    if (installed.has(id) && !same(installed.get(id), signature)) throw Error('Different installed call arm');
    installed.set(id, signature);
    if (leafPlan(plan) && installed.has('B') && installed.has('L')) {
      const [base,baseQueue] = installed.get('B'), [timed,queue,r] = installed.get('L');
      const growth = 66*branch.edges;
      // A new label can widen a section or a hint. Neither can erase
      // any of the original bytes. No ownership or queue records change.
      if (r?.outputBytes-r?.inputBytes !== growth || timed-base < growth ||
          queue-timed !== baseQueue-base) throw Error('Missing installed leaf insertion');
    }
    if (parent) {
      for (const [control,timed] of [['T','L'],['B','M'],['T','R']]) {
        if (!installed.has(control) || !installed.has(timed)) continue;
        const [base,baseQueue] = installed.get(control), [bytes,queue,r] = installed.get(timed);
        const added = r?.outputBytes-r?.inputBytes;
        if (!(added > 0) || bytes-base < added || queue-bytes !== baseQueue-base)
          throw Error('Missing installed parent code');
      }
      if (frame) verifyFrame(installed);
    }
    const alternate = parent ? null : id === 'B' ? 'T' : id === 'T' ? 'B' : null;
    if (alternate && installed.has(alternate) && !same(installed.get(alternate), signature))
      throw Error('Different chained module size');
    if (mode(id) === 'hits') {
      const counts = leafPlan(plan) ? leafHits(row) : checkHits(row);
      if (id === 'X') counts.chain = chainCounts(row.rustChain);
      probes.set(id,p);
      return counts;
    }
    if (row.rustHits !== undefined || row.rustCall !== undefined || row.rustLeaf !== undefined)
      throw Error('Call counters present in timing');
    if (probeOf[id]) {
      const probe = probes.get(probeOf[id]);
      if (!probe || !same({...probe.rust, mode:'timing'}, p.rust))
        throw Error('Different call probe and timed code');
      checkBlockProbes(code(probe), code(p), leafPlan(plan) ? 4*branch.edges : 4);
    }
  };
}

// Frame and eager versions must have identical sources, placements,
// counters and declarations. Each of the three stores is removed once.
function verifyFrame(installed) {
  for (const [eager,deferred] of [['Q','U'],['L','R']]) {
    if (!installed.has(eager) || !installed.has(deferred)) continue;
    const [a,queue,s] = installed.get(eager), [b,other,d] = installed.get(deferred);
    if (s.digest === d.digest || !same({...s,pass:'parentFrame',digest:d.digest,
        outputBytes:s.outputBytes-22},d) || a-b !== 22 || queue-other !== 22)
      throw Error('Unexpected frame publication change');
  }
}

export function leafHits({rustLeaf,rustHits}) {
  const {hot,nested,exhausted,flat} = rustLeaf ?? {};
  if (!rustLeaf || Object.keys(rustLeaf).length !== 4 || hot !== rustHits || !hot ||
      ![hot,nested,exhausted,flat].every(count) || Math.abs(hot-nested-exhausted-flat) > 1)
    throw Error('Invalid guarded leaf outcomes');
  return {hot,nested,exhausted,flat};
}

function comparison(recipe, branch, plan) {
  const compose = plan === 'compose';
  const compare = map(Object.keys(variants), () => hostComparison());
  const evidence = callEvidence(recipe,branch,plan), seen = new Set();
  let guest, browser, adapter;
  return (trial, row) => {
    const {id, pass} = trial;
    const fingerprint = hash(JSON.stringify(row));
    if (seen.has(fingerprint)) throw Error('Reused call replay');
    seen.add(fingerprint);
    const native = id === 'N';
    const g = native ? nativeGuest(row, trial) : row.guest;
    guest ??= g;
    compareGuest(guest, g);
    const cpu = native ? g.cpuMs : g.thread.all.cpuMs;
    if (!(cpu > 0 && cpu <= g.wallMs + 1 && g.guestSeconds > 0)) throw Error('Invalid call CPU clock');
    const stats = {id, pass, cpu:cpu/g.guestSeconds, guestSeconds:g.guestSeconds,
      wallMs:g.wallMs, speed:1000*g.guestSeconds/g.wallMs,
      fresh:g.newPresents, p99:g.fieldP99Ms, slow:g.slowFields};
    if (native) {
      adapter ??= row.data.adapter;
      if (!adapter || adapter !== row.data.adapter || Object.keys(row).some(k => k.startsWith('rust')))
        throw Error('Changed native replay');
      return stats;
    }
    const probe = mode(id) === 'hits';
    browser ??= row.browser;
    const p = row.preparation.prepared;
    if (browser !== row.browser || g.thread.all.cpuProfile !== undefined ||
        p.study || p.outline || p.blockSelection ||
        Object.keys(row).some(k => k.startsWith('rust') && ![leafPlan(plan) ? 'rustLeaf' : 'rustCall','rustHits'].includes(k) &&
          !(id === 'X' && k === 'rustChain')))
      throw Error('Unexpected diagnostic or changed browser');
    compare[id](trial, row, {rustHits:probe});
    checkCompiler(p.regionCompiler);
    checkLowering(probe ? 'hits' : mode(id) === 'control' ? 'cpp' : 'rust', p.rust, trial.branchPass ?? variants[id]);
    const counts = evidence(id,p,row);
    if (probe) return {id,pass,counts};
    const {gameplay,warmup} = row.profile.continuity;
    const costs = {codeBytes:p.codeBytes, bytes:p.bytes, installedBytes:g.regions.bytes,
      entries:p.entries, modules:p.modules, prepMs:p.ms, installMs:g.regions.installMs,
      runtimeCompiles:g.compiles, runtimeCompileMs:g.compileMs, maxMs:g.fieldMaxMs,
      drops:row.gpu.dropped, audioMs:gameplay.uncoveredMs, warmupAudioMs:warmup.uncoveredMs,
      rendererCpuSeconds:row.profile.browser.rendererCpu, startupBackingMiB:row.startupBackingMiB};
    if (Object.values(costs).some(n => !Number.isFinite(n) || n < 0))
      throw Error('Missing call timing costs');
    if (branch) {
      const {edges,local,others,otherLocal} = p.call;
      return {...stats, ...costs, edges, local, ...(others !== undefined && {others,otherLocal})};
    }
    if (compose) costs.chainAdded = p.chainStub.added;
    if ((plan === 'reuse' || compose) && p.rust)
      return {...stats, ...costs, publicBytes:p.rust.publicBytes, privateBytes:p.rust.privateBytes};
    return {...stats, ...costs};
  };
}

// CPU units throughout are emulation-thread ms per guest second.
// The nested interventions telescope as BA + MB + LM = LA. No ungrouped
// Rust arm exists to estimate a grouping-by-compiler factorial effect.
export function scoreCalls(rows, plan = 'pilot', selected) {
  const scene = studyScene(plan,selected);
  const trials = trialOrder(plan);
  if (rows.length !== trials.length || trials.some(({id,pass}, i) =>
    rows[i].id !== id || rows[i].pass !== pass)) throw Error('Incomplete call orders');
  const branches = branchPlan(plan), placement = plan === 'placement' || branches;
  const leaf = leafPlan(plan), probeCount = leaf ? 1 : 2;
  const timed = placement ? rows : rows.slice(probeCount);
  const frame = framePlan(plan), reuse = plan === 'reuse', compose = plan === 'compose';
  const baseline = frame ? 'T' : reuse ? 'B' : 'A';
  const arms = [...(frame ? 'TLR' : parentPlan(plan) ? 'ABTML' : leaf ? 'ABL' : compose ? 'ABLHF' : reuse ? 'BLR' : branches ? 'ASB' : placement ? 'ASTB' : 'ABML')];
  const contrasts = frame ? ['LT','RT','RL'] : parentPlan(plan) ? ['BA','TB','MB','LT','LM','LA','TA','MA'] : leaf ? ['BA','LB','LA'] : compose ? ['HB','FL','FB','FA','FH','LB','BA','LA'] :
    reuse ? ['LB','RL','RB'] : branches ? ['SA','BS','BA'] :
      placement ? ['SA','TA','TS','BT','BS','BA'] : ['BA','MB','LM','LB','MA','LA'];
  const orders = [1,2].map(pass => {
    const order = timed.filter(r => r.pass === pass);
    const cells = Object.fromEntries(order.map(r => [r.id,r]));
    if (order.some(r => !Number.isFinite(r.cpu) || r.cpu <= 0)) throw Error('Missing CPU observation');
    const delta = map(contrasts, ([x,y]) => cells[x].cpu - cells[y].cpu);
    // Negative means the faster exit saved more CPU with the live caller
    // than with the grouped C++ caller. Compare in common CPU units.
    return {pass, order:order.map(r => r.id).join(''), cells,
      ratios:map(arms, id => cells[id].cpu/cells.N.cpu), delta,
      ...(compose && {interaction:delta.FL-delta.HB}),
      percent:map(contrasts, k => 100*delta[k]/cells[k[1]].cpu),
      ['pointsOf'+baseline]:map(contrasts, k => 100*delta[k]/cells[baseline].cpu)};
  });
  const [a,b] = orders;
  const mean = (keys, metric) => map(keys,k => (a[metric][k]+b[metric][k])/2);
  const probes = placement ? {} : map(trials.slice(0,probeCount).map(t => t.id),id => rows.find(r => r.id === id).counts);
  return {scene,plan,probes,orders,
    meanCpu:map([...arms,'N'], id => (a.cells[id].cpu+b.cells[id].cpu)/2),
    meanRatio:mean(arms,'ratios'), meanDelta:mean(contrasts,'delta'),
    ...(compose && {meanInteraction:(a.interaction+b.interaction)/2}),
    ['meanPointsOf'+baseline]:mean(contrasts,'pointsOf'+baseline),
    orderInteraction:map(contrasts,k => b.delta[k] - a.delta[k]),
    sameFresh:orders.every(o => arms.every(id => o.cells[id].fresh === o.cells[baseline].fresh))};
}

export function checkRecipe(bytes, {recipe, inputs, cpus, siblings, plan, scene}) {
  const selection = JSON.parse(bytes);
  checkCores(cpus, siblings);
  if (!digest(inputs) || hash(bytes) !== recipe || selection.inputs !== inputs ||
      selection.cpus !== cpus || !same(selection.siblings, siblings))
    throw Error('Call recipe does not match scene or cores');
  if (usesScene(plan)) {
    if (parentPlan(plan)) {
      if (selection.owners?.length !== 3 || selection.edges?.length !== 1 ||
          selection.edges[0].originalLocal) throw Error('Expected a single parent edge');
      checkBranchRecipe({...selection,owners:selection.owners.slice(0,2)});
    } else checkBranchRecipe(selection);
    if (studyScene(plan,scene) !== selection.scene) throw Error('Invalid branch scene');
    return {owners:selection.owners.length, edges:selection.edges.length,
      originalLocal:selection.edges.filter(e => e.originalLocal).length};
  }
}

export function readRecord(manifest, trial, index, bytes) {
  const row = JSON.parse(bytes);
  if (!same(manifest.reports[index],[trial.file,hash(bytes)]) || row.file !== trial.file ||
      (usesScene(manifest.plan) && (manifest.scene !== trial.scene || row.scene !== trial.scene)) ||
      row.id !== trial.id || ['recipe','inputs','build','plan'].some(k => row[k] !== manifest[k]))
    throw Error('Changed call evidence');
  return row.result;
}

// Suppress raw child output and input paths in CLI failures. Keep the
// underlying exception available to the local verifier.
class StudyError extends Error {
  constructor(trial, stage, cause) {
    super('Call study failed at ' + trial.file + ' during ' + stage, {cause});
  }
}

export function checkStudy(out) {
  const manifest = JSON.parse(readFileSync(join(out, 'suite.json')));
  const {cpus, plan, recipe, build, reports} = manifest;
  const branch = checkRecipe(readFileSync(join(out, 'recipe.json')), manifest);
  const trials = schedule(cpus,plan,manifest.scene);
  if (!plan || !digest(build) || !Array.isArray(reports) || reports.length !== trials.length ||
      readdirSync(out).length !== trials.length + 2) throw Error('Incomplete call ledger');
  const verify = comparison(recipe,branch,plan);
  const rows = trials.map((trial,i) => {
    try {
      const bytes = readFileSync(join(out, trial.file));
      return verify(trial,readRecord(manifest,trial,i,bytes));
    } catch (error) {
      throw new StudyError(trial,'ledger validation',error);
    }
  });
  return scoreCalls(rows,plan,manifest.scene);
}

async function run(out, inputs, cpus, recipeFile, plan = 'pilot') {
  if (process.env.DOLPHIN_LINUX_GPU !== '1') throw Error('Expected hardware GPU');
  const bytes = readFileSync(recipeFile);
  const scene = studyScene(plan,usesScene(plan) ? JSON.parse(bytes).scene : undefined);
  const trials = schedule(cpus,plan,scene);
  const source = fixtures(inputs).get(scene);
  const identity = () => hash(JSON.stringify(source().map(snapshot)));
  const selection = usesScene(plan) ? {scene} : {};
  const manifest = {plan, ...selection, cpus, siblings:topology(cpus), inputs:identity(), recipe:hash(bytes), reports:[]};
  const branch = checkRecipe(bytes,manifest);
  const compiler = parentPlan(plan) ? 'parentInline' : leafPlan(plan) ? 'leafInline' : branch ? 'branchJoint' : plan === 'compose' ? 'callCompose' :
    plan === 'reuse' ? 'callReuse' : 'callLive';
  manifest.build = build(compiler);
  const verify = comparison(manifest.recipe,branch,plan);
  mkdirSync(out,{mode:0o700});
  const recipe = resolve(out,'recipe.json');
  save(recipe,bytes);
  for (const trial of trials) {
    const {file,id} = trial;
    let result, summary, stage = 'execution';
    try {
      result = await execute(trial, source(), recipe);
      stage = 'build and input verification';
      if (identity() !== manifest.inputs || build(compiler) !== manifest.build ||
          hash(readFileSync(recipe)) !== manifest.recipe)
        throw Error('Changed call replay inputs');
      stage = 'result validation';
      summary = verify(trial,result);
    } catch (error) {
      if (trial.id === 'N' && stage === 'execution' && /^Native Dolphin stopped \(exit /.test(error.message))
        console.error(error.message);
      throw new StudyError(trial,stage,error);
    }
    const record = JSON.stringify({file,id,plan,...selection,inputs:manifest.inputs,recipe:manifest.recipe,
      build:manifest.build,result});
    save(join(out,file),record);
    manifest.reports.push([file,hash(record)]);
    console.error(manifest.reports.length + '/' + trials.length, file, JSON.stringify(summary));
  }
  save(join(out,'suite.json'), JSON.stringify(manifest));
  return checkStudy(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd,out,...args] = process.argv.slice(2);
  try {
    if (cmd === 'run' && out && (args.length === 3 || (args.length === 4 &&
        (usesScene(args[3]) || ['repeat','reuse','compose','placement'].includes(args[3])))))
      console.log(JSON.stringify(await run(out,...args)));
    else if (cmd === 'check' && out && !args.length) console.log(JSON.stringify(checkStudy(out)));
    else throw Error('Invalid command');
  } catch (error) {
    console.error(error instanceof StudyError ? error.message :
      'Call study failed. Expected run NEW_DIR INPUTS CPUS RECIPE_JSON [repeat|reuse|compose|placement|branches|branchesRepeat|leaf|leafRepeat|parent|parentRepeat|frame|frameRepeat] or check DIR');
    process.exitCode = 1;
  }
}
