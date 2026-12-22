// SPDX-License-Identifier: GPL-2.0-or-later
import {pairs} from './compare-playback.mjs';
import {validateRepeatContext} from './guest-repeats.mjs';

// Accept the kernel's canonical list syntax so we can compare the actual
// guest task's affinity verbatim. Limit ranges before expanding them.
export function parseCpus(value, size) {
  const cpus = new Set();
  let previous = -2;
  if (typeof value !== 'string') throw Error('Missing scheduler affinity');
  for (const part of value.split(',')) {
    const match = /^(0|[1-9]\d*)(?:-([1-9]\d*))?$/.exec(part);
    if (!match) throw Error('Invalid scheduler affinity');
    const first = Number(match[1]), last = Number(match[2] ?? first);
    if (first <= previous + 1 || last >= 65536 || last - first >= size || (match[2] && last <= first))
      throw Error('Invalid scheduler CPU range');
    for (let i = first; i <= last; ++i) cpus.add(i);
    previous = last;
  }
  if (cpus.size !== size) throw Error('Unexpected scheduler CPU count');
  return cpus;
}

// Adjacent compiler versions measured on every scene and affinity.
export const pairedControls = new Map([['xer','msr'], ['rfi','xer'], ['continue','rfi']]);

export function schedulerTrials(affinity, candidate = 'msr', diagnostic = false) {
  if (!Array.isArray(affinity) || affinity.length !== 2) throw Error('Missing scheduler affinity pair');
  const [narrow, wide] = affinity;
  const base = parseCpus(narrow, 2), expanded = parseCpus(wide, 4);
  if (![...base].every(cpu => expanded.has(cpu))) throw Error('Expected nested scheduler affinities');

  // Each scene starts on the opposite mask from its cadence partner. The
  // compiler pair reverses at the second mask. Starting the half-rate scenes
  // with the candidate puts each arm and mask in every time slot once.
  const trial = (scene, cadence, arm, cpus, pass) =>
    ({scene, cadence, arm, cpus, pass, suffix:'-' + (cpus === narrow ? 'two' : 'four') + '-' + pass});
  const masks = diagnostic ? [wide, narrow] : [narrow, wide];
  const scenes = pairs(...masks).filter(([scene]) => scene !== 'D');
  let stress, rest;
  if (candidate === 'unmatched' && !diagnostic) candidate = 'rfi';
  if (candidate === 'returns' || candidate === 'unmatched') {
    // Separate binaries and processes. Reverse the mask order for attribution.
    const arm = diagnostic ? candidate : 'xer';
    stress = masks.map(cpus => [arm, cpus]);
    rest = scenes.flatMap(([scene, cadence, first, second]) =>
      [first, second].map(cpus => trial(scene, cadence, arm, cpus, 1)));
  } else if (diagnostic) throw Error('Unexpected scheduler diagnostics');
  else if (pairedControls.has(candidate)) {
    const control = pairedControls.get(candidate);
    stress = [[control,narrow], [candidate,narrow], [candidate,wide], [control,wide]];
    rest = scenes.flatMap(([scene, cadence, first, second]) => {
      const [a, b] = cadence === 'full' ? [control,candidate] : [candidate,control];
      return [[a,first], [b,first], [b,second], [a,second]]
        .map(([arm, cpus]) => trial(scene, cadence, arm, cpus, 1));
    });
  } else if (candidate === 'msr') {
    // Retain the original FE/MSR order when checking earlier captures.
    stress = [['fe',narrow], ['msr',wide], ['msr',narrow], ['fe',wide]];
    rest = scenes.flatMap(([scene, cadence, ...masks]) =>
      masks.map(cpus => trial(scene, cadence, 'msr', cpus, 1)));
  } else throw Error('Unknown scheduler candidate');

  // Reverse the stress matrix so each combination has symmetric time slots.
  const block = (list, pass) => list.map(([arm, cpus]) => trial('D', 'stress', arm, cpus, pass));
  return [...block(stress, 1), ...rest, ...block(stress.reverse(), 2)];
}

const close = (a, b) => Math.abs(a - b) < 1e-6;

export function checkScheduler(thread, cpus, options) {
  validateRepeatContext(thread, options);
  return checkAffinity(thread, cpus);
}

// The linked worker has no browser timer admission records. Both hosts
// still need the same task-level CPU bounds and the exact requested mask.
export function checkAffinity(thread, cpus) {
  const {all, scheduler:s, repeatContext, pictures} = thread;
  if (!s || s.cpusAllowedList !== cpus ||
      !Number.isSafeInteger(s.polls) || s.polls < 4 || !Number.isFinite(s.pollCpuMs) || s.pollCpuMs < 0 ||
      ![s.startBracketMs,s.endBracketMs].every(n => Number.isFinite(n) && n > 0 && n <= 250) ||
      ![s.runQueueMinMs,s.runQueueMaxMs,s.otherOffCpuMinMs,s.otherOffCpuMaxMs].every(
        n => Number.isFinite(n) && n >= 0) ||
      s.runQueueMinMs > s.runQueueMaxMs || s.otherOffCpuMinMs > s.otherOffCpuMaxMs ||
      !close(s.runQueueMinMs + s.otherOffCpuMaxMs, all.offCpuMs) ||
      !close(s.runQueueMaxMs + s.otherOffCpuMinMs, all.offCpuMs) ||
      !['voluntary','involuntary'].every(k => {
        const low = s[k + 'Min'], high = s[k + 'Max'];
        return Number.isSafeInteger(low) && Number.isSafeInteger(high) && low >= 0 && low <= high;
      }))
    throw Error('Invalid scheduler evidence or affinity');
  return {scheduler:s, offCpuMs:all.offCpuMs, beforeResumeMs:all.beforeResumeMs,
    repeatContext, pictures};
}
