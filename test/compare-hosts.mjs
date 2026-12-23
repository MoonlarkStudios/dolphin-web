// SPDX-License-Identifier: GPL-2.0-or-later
import {browserVariants} from '../scripts/browser-engine.mjs';
import {checkContinuity} from './audio-continuity.mjs';
import {checkRefill} from './refill.mjs';
import {checkRefillTrace} from './refill-trace.mjs';
import {checkCpu, compilerProbes} from './compare-msr.mjs';
import {checkClock, checkReplay} from './compare-playback.mjs';
import {checkInstalledReplay, comparePlans} from './compare-regions.mjs';
import {checkAffinity, checkScheduler, schedulerTrials} from './compare-scheduler.mjs';
import {checkPictures} from './desktop/metrics.mjs';
import {compareGuest} from './guest.mjs';
import {checkRegions} from './guest-regions.mjs';
import {runProbe} from './rust-regions/register-run.js';
import {returnArms} from './rust-regions/return-routes.mjs';
import {loadArms} from './rust-regions/load-routes.mjs';
import {cumulativeLoadArms,cumulativeHits} from './rust-regions/cumulative-load-routes.mjs';
import {endianArm,endianHits} from './rust-regions/endian-routes.mjs';
import {scalarArm,scalarHits} from './rust-regions/scalar-routes.mjs';
import {dualChannels} from './rust-regions/dual-dispatch.mjs';

// Alternate the first host within each compiler pair. Reverse the entire
// stress block at the end, including which frontend goes first.
export function hostTrials(affinity) {
  return schedulerTrials(affinity, 'continue').flatMap((trial, i) => {
    const targets = ['direct','emulatorjs-worker'];
    if (i % 2) targets.reverse();
    return targets.map(target => ({...trial, target,
      file:[trial.scene, target, trial.arm + trial.suffix].join('-') + '.json'}));
  });
}

function workerEvidence(row, cadence, variant, sampled, gpr, rustHits) {
  const {guest:g, profile:{run, audio}} = row;
  if (g.thread.repeatContext !== undefined || !Number.isSafeInteger(run?.calls) || run.calls <= 0 ||
      run.workerCalls !== run.calls || !Number.isSafeInteger(audio?.nonSilent) || audio.nonSilent <= 0 ||
      !Number.isSafeInteger(audio.buffers) || audio.buffers < audio.nonSilent ||
      !Number.isFinite(audio.seconds) || audio.seconds <= 0 ||
      !Number.isFinite(audio.uncoveredMs) || audio.uncoveredMs < 0 ||
      !Number.isFinite(audio.worstGapMs) || audio.worstGapMs < 0 ||
      !Number.isSafeInteger(audio.gapsOver1Ms) || audio.gapsOver1Ms < 0)
    throw Error('Missing RetroArch worker execution or audio');
  checkClock(row, sampled || gpr || rustHits ? 'diagnostic' : 'on');
  checkRegions(g.regions, 'on', {...browserVariants.get(variant), gpr});
  checkInstalledReplay(row, 'on', g.newPresents, sampled);
  if (cadence !== 'half') checkPictures(row, cadence === 'full');
}

// Keep the original compiler comparison on normal audio. Pair each worker
// RFI control with one refill trial. Reverse the pair at the other affinity
// and on the closing stress pass so the whole opening sequence reverses.
export function refillTrials(affinity) {
  return hostTrials(affinity).flatMap(trial => {
    if (trial.target === 'direct') return [trial];
    const normal = {...trial, refill:'normal'};
    if (trial.arm !== 'rfi') return [normal];
    const low = {...trial, refill:'low', file:trial.file.replace('.json', '-low.json')};
    const order = trial.scene.charCodeAt(0) + trial.pass + Number(trial.cpus === affinity[0]);
    return order % 2 ? [normal, low] : [low, normal];
  });
}

function cumulativeChannels(row,mode,probe) {
  if (typeof mode !== 'string' || !Object.hasOwn(cumulativeLoadArms,mode) || probe !== (mode === 'probe'))
    return false;
  const arm = cumulativeLoadArms[mode], p = row.preparation?.prepared;
  if (p?.gather?.mode !== arm.gather || p.publicPair?.mode !== arm.pair || p.loadGroup?.mode !== arm.load ||
      !Number.isFinite(p.loadSetupMs) || p.loadSetupMs < 0 ||
      !Number.isFinite(p.publicPair.setupMs) || p.publicPair.setupMs < 0 ||
      ['privateReturn','registerRun','dispatchExit','chainStub','call','study','outline'].some(k => k in p) ||
      Object.keys(p).some(k => k.startsWith('rust')))
    return false;
  const keys = Object.keys(row).filter(k => k.startsWith('rust'));
  if (!probe) return keys.length === 0 && p.loadGroup.markers === 0 && p.publicPair.marked === 0;
  return p.loadGroup.markers > 0 && p.publicPair.marked > 0 && keys.length === 3 &&
    keys.every(k => ['rustHits','rustPairCalls','rustLoads'].includes(k)) &&
    cumulativeHits(row.rustLoads,row.rustPairCalls) === row.rustHits;
}

// Both studies use the same frozen weighted batch, pair probe and FIFO
// binding. Keep the execution counters and arm receipts study-specific.
function pairedChannels(row,id,probe,study) {
  const scalar = study === 'scalar';
  const arm = scalar ? scalarArm(id) : endianArm(id);
  const p = row.preparation?.prepared;
  if (arm.probe !== probe || p?.[study]?.id !== id || 'mode' in p[study] ||
      p.gather?.mode !== 'timing' || p.gather.link !== 1 || p.publicPair?.mode !== arm.pair ||
      !Number.isFinite(p.publicPair.setupMs) || p.publicPair.setupMs < 0 ||
      !Number.isSafeInteger(p.publicPair.marked) || (probe ? p.publicPair.marked <= 0 : p.publicPair.marked !== 0) ||
      p.placement?.applied !== true || !/^[a-f0-9]{64}$/.test(p.placement.batch?.digest) ||
      ('audit' in p.placement) !== probe || ('outputTables' in p.placement) !== probe ||
      ['loadGroup','loadSetupMs','privateReturn','returnSetupMs','registerRun','registerSetupMs',
        'dispatchExit','chainStub','call','study','outline','blockInputs','blockSelection'].some(k => k in p) ||
      Object.keys(p).some(k => k.startsWith('rust')) || 'outlineCounts' in row || 'privateExits' in row)
    return false;
  const keys = Object.keys(row).filter(k => k.startsWith('rust'));
  if (!probe) return keys.length === 0;
  const visits = scalar ? 'rustScalar' : 'rustEndian';
  const hits = scalar ? scalarHits : endianHits;
  const allowed = id === 'H' ? ['rustHits','rustPairCalls',visits] : ['rustHits','rustPairCalls'];
  return keys.length === allowed.length && allowed.every(k => keys.includes(k)) &&
    hits(id,row.rustPairCalls,row[visits]) === row.rustHits;
}

function hasRustProbe(row) {
  const {rust, chainStub, gather, dispatchExit, registerRun, loadGroup, publicPair, privateReturn} = row.preparation?.prepared ?? {};
  if (privateReturn !== undefined || row.rustReturns !== undefined)
    return privateReturn?.mode === 'probe' && !rust && !chainStub && !gather && !dispatchExit &&
      !registerRun && !publicPair && !loadGroup && Array.isArray(row.rustReturns) && row.rustReturns.length === 4 &&
      Array.from(row.rustReturns).every(n => Number.isSafeInteger(n) && n >= 0) &&
      row.rustReturns[0] === row.rustHits && row.rustHits === row.rustReturns.slice(1).reduce((n,v) => n+v,0) &&
      Object.keys(row).every(k => !k.startsWith('rust') || k === 'rustHits' || k === 'rustReturns');
  if (publicPair !== undefined || row.rustPairCalls !== undefined)
    return publicPair?.mode === 'hits' && ['control','timing'].includes(gather?.mode) &&
      !rust && !chainStub && !dispatchExit && !registerRun && !loadGroup &&
      Array.isArray(row.rustPairCalls) && row.rustPairCalls.length === 4 && row.rustPairCalls[0] > 0 &&
      Array.from(row.rustPairCalls).every(n => Number.isSafeInteger(n) && n >= 0) &&
      row.rustPairCalls.reduce((n,v) => n+v,0) === row.rustHits &&
      Object.keys(row).every(k => !k.startsWith('rust') || k === 'rustHits' || k === 'rustPairCalls');
  if (loadGroup !== undefined || row.rustLoads !== undefined)
    return loadGroup?.mode === 'probe' && !rust && !chainStub && !gather && !dispatchExit && !registerRun &&
      Array.isArray(row.rustLoads) && row.rustLoads.length === 12 &&
      Array.from(row.rustLoads).every(n => Number.isSafeInteger(n) && n >= 0) &&
      row.rustLoads[0]+row.rustLoads[6] === row.rustHits &&
      Object.keys(row).every(k => !k.startsWith('rust') || k === 'rustHits' || k === 'rustLoads');
  if (registerRun || row.rustRuns !== undefined) return !rust && !chainStub && !gather && !dispatchExit &&
    runProbe(registerRun?.mode) && Array.isArray(row.rustRuns) &&
    row.rustRuns.length === 8 && row.rustRuns.every(n => Number.isSafeInteger(n) && n >= 0) &&
    row.rustRuns.reduce((n,v) => n+v,0) === row.rustHits &&
    Object.keys(row).every(k => !k.startsWith('rust') || k === 'rustHits' || k === 'rustRuns');
  if (dispatchExit || row.rustDispatch !== undefined) return !rust && !chainStub && !row.rustChain &&
    gather?.mode === 'control' && !row.rustGather && ['train','verify'].includes(dispatchExit?.mode) &&
    Array.isArray(row.rustDispatch) && row.rustDispatch.reduce((n,r) => n+r[1],0) === row.rustHits;
  if (gather || row.rustGather !== undefined) return !rust && !chainStub && !row.rustChain &&
    ['hits','probe'].includes(gather?.mode) && row.rustGather &&
    ['write_u8','write_u16','write_u32'].reduce((n,k) => n+row.rustGather[k]?.calls,0) === row.rustHits;
  if (!chainStub) return rust?.mode === 'hits' && row.rustChain === undefined;
  if (!rust) return chainStub.mode === 'hits' && row.rustChain?.hit === row.rustHits;
  if (rust.mode !== 'hits' || rust.pass !== 'callLive' || !row.rustCall) return false;
  return chainStub.mode === 'control' ? row.rustChain === undefined :
    chainStub.mode === 'hits' && Number.isSafeInteger(row.rustChain?.hit) && row.rustChain.hit > 0;
}

export function hostComparison() {
  // The same scene must give the same controls, clock samples and region
  // plan across all hosts, compilers and masks. Preparation time may vary.
  const scenes = new Map();
  let browser;
  return ({scene, arm, target, pass, cpus, cadence, refill}, row,
    {sampled = false, gpr = false, rustHits = false, returnMode, loadMode, cumulativeLoad,
      endian, lanes = false, bias = false, scalar, dual} = {}) => {
    const {guest:g, preparation:p, profile} = row;
    const variant = compilerProbes.get(arm);
    const direct = target === 'direct';
    const joint = cumulativeLoad !== undefined;
    const vectors = endian !== undefined;
    const scalarRun = scalar !== undefined;
    const conflict = sampled || gpr || joint || returnMode !== undefined || loadMode !== undefined ||
      target !== 'emulatorjs-worker' || arm !== 'continue' || refill !== 'normal';
    if (scalarRun ? conflict || vectors || !pairedChannels(row,scalar,rustHits,'scalar') :
        'rustScalar' in row || Object.hasOwn(p?.prepared ?? {},'scalar'))
      throw Error('Expected isolated scalar evidence');
    if (vectors ? conflict || !pairedChannels(row,endian,rustHits,'endian') ||
        lanes && bias || lanes !== Object.hasOwn(p.prepared.endian,'lanes') ||
        bias !== Object.hasOwn(p.prepared.endian,'biases') :
        lanes || bias || 'rustEndian' in row || Object.hasOwn(p?.prepared ?? {},'endian'))
      throw Error('Expected isolated endian evidence');
    if (dual !== undefined ? conflict || vectors || scalarRun || !dualChannels(row,dual,rustHits) :
        p?.prepared?.dispatchExit !== undefined && p.prepared.publicPair !== undefined)
      throw Error('Expected isolated dual dispatch evidence');
    if (joint && (sampled || gpr || returnMode !== undefined || loadMode !== undefined ||
        scene !== 'D' || target !== 'emulatorjs-worker' || arm !== 'continue' || refill !== 'normal' ||
        !cumulativeChannels(row,cumulativeLoad,rustHits)))
      throw Error('Expected isolated cumulative load evidence');
    if (loadMode !== undefined && (sampled || gpr || rustHits || returnMode !== undefined ||
        scene !== 'D' || target !== 'emulatorjs-worker' || arm !== 'continue' || refill !== 'normal' ||
        !Object.values(loadArms).includes(loadMode) || p?.prepared?.loadGroup?.mode !== loadMode ||
        p.prepared.loadGroup.markers !== 0 || p.prepared.publicPair !== undefined ||
        p.prepared.gather !== undefined || Object.keys(row).some(k => k.startsWith('rust'))))
      throw Error('Expected isolated load group timing');
    if (returnMode !== undefined && (sampled || gpr || rustHits || scene !== 'D' ||
        target !== 'emulatorjs-worker' || arm !== 'continue' || refill !== 'normal' ||
        !Object.values(returnArms).includes(returnMode) || p?.prepared?.privateReturn?.mode !== returnMode ||
        Object.keys(row).some(k => k.startsWith('rust'))))
      throw Error('Expected isolated private return timing');
    if (rustHits ? sampled || gpr || target !== 'emulatorjs-worker' || arm !== 'continue' ||
        refill !== 'normal' || (!joint && !vectors && !scalarRun && dual === undefined && !hasRustProbe(row)) ||
        !Number.isSafeInteger(row.rustHits) ||
        row.rustHits < 1 : row.rustHits !== undefined || row.rustChain !== undefined ||
        row.rustGather !== undefined || ['hits','probe'].includes(p?.prepared?.gather?.mode) ||
        row.rustRuns !== undefined || runProbe(p?.prepared?.registerRun?.mode) ||
        row.rustPairCalls !== undefined || p?.prepared?.publicPair?.mode === 'hits' ||
        row.rustLoads !== undefined || !joint && loadMode === undefined && p?.prepared?.loadGroup !== undefined ||
        row.rustReturns !== undefined || returnMode === undefined && p?.prepared?.privateReturn !== undefined ||
        row.rustDispatch !== undefined || ['train','verify'].includes(p?.prepared?.dispatchExit?.mode))
      throw Error('Expected separate evidence of executed Rust edits');
    if (sampled && (direct || arm !== 'continue' || refill !== 'normal'))
      throw Error('CPU attribution requires the normal continuation worker');
    if (gpr && (sampled || target !== 'emulatorjs-worker' || arm !== 'continue' || refill !== 'normal'))
      throw Error('GPR diagnostics require a separate normal continuation worker');
    browser ??= row.browser;
    if (!browser || row.browser !== browser || row.target !== target || row.variant !== (gpr ? 'region-gpr' : variant) ||
        profile.nativeProfileBeforeLoad !== (direct ? undefined : true) ||
        row.holdA !== true || row.control !== 'sync-idle' || g.dispatch !== browserVariants.get(variant).mode ||
        g.speed !== 0 || g.syncOnIdle !== true || p?.mode !== 'on' || g.fields !== 1440 ||
        profile.display !== undefined || profile.startup !== undefined ||
        g.thread.xfb !== undefined || g.thread.vi !== undefined || g.thread.deadline !== undefined ||
        g.periods.length !== 6 || !Number.isSafeInteger(g.newPresents) || g.newPresents > g.fields ||
        g.periods.some(group => !Number.isSafeInteger(group.newPresents) || group.newPresents <= 0 ||
          group.newPresents > 240 || (cadence === 'half' && group.newPresents !== 120)) ||
        g.newPresents !== g.periods.reduce((n, group) => n + group.newPresents, 0) ||
        (cadence === 'full' && g.newPresents !== g.fields))
      throw Error('Different host replay or incomplete picture cadence');
    const ref = scenes.get(scene) ?? row;
    compareGuest(ref.guest, g);
    comparePlans(ref.preparation.prepared, p.prepared);
    checkCpu(g.thread);
    checkContinuity(profile.continuity, direct, g.wallMs);
    checkRefill(profile.continuity.refill, refill, profile.continuity.warmup);
    checkRefillTrace(profile.continuity.refill, profile.continuity.gameplay);
    if (direct) {
      checkReplay(row, ref.direct ?? row, cadence, variant);
      checkScheduler(g.thread, cpus, {requirePairs:true});
    } else {
      workerEvidence(row, cadence, variant, sampled, gpr, rustHits);
      checkAffinity(g.thread, cpus);
    }
    const display = profile.presentation;
    if (!(display?.new > 0) || display.older !== 0 || !Number.isFinite(display.newHz) ||
        display.newHz <= 0 || !Number.isSafeInteger(g.slowFields) || g.slowFields < 0 ||
        g.slowFields > g.fields || !(g.fieldP99Ms > 0))
      throw Error('Missing tagged presentation or field timing');
    scenes.set(scene, {guest:ref.guest, preparation:ref.preparation, direct:ref.direct ?? (direct ? row : undefined)});
    if (sampled || gpr || rustHits) return; // Never score a diagnostic as a timing arm.
    return {scene, arm, target, pass, cpus, fresh:g.newPresents, slow:g.slowFields,
      cpuMs:g.thread.all.cpuMs / g.fields, wallMs:g.wallMs / g.fields, p99Ms:g.fieldP99Ms,
      newHz:display.newHz, drops:row.gpu.dropped, continuity:profile.continuity,
      ...(direct ? {underruns:profile.audioUnderruns, early:profile.firstFiveSeconds} :
        {gaps:profile.audio.gapsOver1Ms, uncoveredMs:profile.audio.uncoveredMs, worstGapMs:profile.audio.worstGapMs})};
  };
}
