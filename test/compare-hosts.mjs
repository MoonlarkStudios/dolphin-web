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

function workerEvidence(row, cadence, variant) {
  const {guest:g, profile:{run, audio}} = row;
  if (g.thread.repeatContext !== undefined || !Number.isSafeInteger(run?.calls) || run.calls <= 0 ||
      run.workerCalls !== run.calls || !Number.isSafeInteger(audio?.nonSilent) || audio.nonSilent <= 0 ||
      !Number.isSafeInteger(audio.buffers) || audio.buffers < audio.nonSilent ||
      !Number.isFinite(audio.seconds) || audio.seconds <= 0 ||
      !Number.isFinite(audio.uncoveredMs) || audio.uncoveredMs < 0 ||
      !Number.isFinite(audio.worstGapMs) || audio.worstGapMs < 0 ||
      !Number.isSafeInteger(audio.gapsOver1Ms) || audio.gapsOver1Ms < 0)
    throw Error('Missing RetroArch worker execution or audio');
  checkClock(row, 'on');
  checkRegions(g.regions, 'on', browserVariants.get(variant));
  checkInstalledReplay(row, 'on', g.newPresents);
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

export function hostComparison() {
  // The same scene must give the same controls, clock samples and region
  // plan across all hosts, compilers and masks. Preparation time may vary.
  const scenes = new Map();
  let browser;
  return ({scene, arm, target, pass, cpus, cadence, refill}, row) => {
    const {guest:g, preparation:p, profile} = row;
    const variant = compilerProbes.get(arm);
    const direct = target === 'direct';
    browser ??= row.browser;
    if (!browser || row.browser !== browser || row.target !== target || row.variant !== variant ||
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
      workerEvidence(row, cadence, variant);
      checkAffinity(g.thread, cpus);
    }
    const display = profile.presentation;
    if (!(display?.new > 0) || display.older !== 0 || !Number.isFinite(display.newHz) ||
        display.newHz <= 0 || !Number.isSafeInteger(g.slowFields) || g.slowFields < 0 ||
        g.slowFields > g.fields || !(g.fieldP99Ms > 0))
      throw Error('Missing tagged presentation or field timing');
    scenes.set(scene, {guest:ref.guest, preparation:ref.preparation, direct:ref.direct ?? (direct ? row : undefined)});
    return {scene, arm, target, pass, cpus, fresh:g.newPresents, slow:g.slowFields,
      cpuMs:g.thread.all.cpuMs / g.fields, wallMs:g.wallMs / g.fields, p99Ms:g.fieldP99Ms,
      newHz:display.newHz, drops:row.gpu.dropped, continuity:profile.continuity,
      ...(direct ? {underruns:profile.audioUnderruns, early:profile.firstFiveSeconds} :
        {gaps:profile.audio.gapsOver1Ms, uncoveredMs:profile.audio.uncoveredMs, worstGapMs:profile.audio.worstGapMs})};
  };
}
