// SPDX-License-Identifier: GPL-2.0-or-later
import {pairs} from './compare-playback.mjs';
import {validateRepeatContext} from './guest-repeats.mjs';

// Accept the kernel's canonical list syntax so we can compare the actual
// guest task's affinity verbatim. Limit ranges before expanding them.
function parseCpus(value, size) {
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

export function schedulerTrials(affinity) {
  if (!Array.isArray(affinity) || affinity.length !== 2) throw Error('Missing scheduler affinity pair');
  const [narrow, wide] = affinity;
  const base = parseCpus(narrow, 2), expanded = parseCpus(wide, 4);
  if (![...base].every(cpu => expanded.has(cpu))) throw Error('Expected nested scheduler affinities');

  // Reverse the complete stress matrix around the other four scenes, so
  // each compiler and affinity combination occupies symmetric time slots.
  const stress = [['fe',narrow], ['msr',wide], ['msr',narrow], ['fe',wide]];
  const trial = (scene, cadence, arm, cpus, pass) =>
    ({scene, cadence, arm, cpus, suffix:'-' + (cpus === narrow ? 'two' : 'four') + '-' + pass});
  const block = (list, pass) => list.map(([arm, cpus]) => trial('D', 'stress', arm, cpus, pass));
  const rest = pairs(narrow, wide).filter(([scene]) => scene !== 'D').flatMap(([scene, cadence, ...masks]) =>
    masks.map(cpus => trial(scene, cadence, 'msr', cpus, 1)));
  return [...block(stress, 1), ...rest, ...block(stress.reverse(), 2)];
}

const close = (a, b) => Math.abs(a - b) < 1e-6;

export function checkScheduler(thread, cpus) {
  const {all, scheduler:s, repeatContext, pictures} = thread;
  validateRepeatContext(thread);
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
