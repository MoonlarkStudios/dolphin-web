// SPDX-License-Identifier: GPL-2.0-or-later
import {playbackScenes} from '../compare-playback.mjs';
import {parseCpus} from '../compare-scheduler.mjs';
import {cpuGroups} from '../guest-cpu.mjs';

// Keep a fresh sampled launch separate from the two unsampled clocks.
// Reverse the stress triple at the end to expose order effects.
export function profileTrials(cpus) {
  parseCpus(cpus, 4);
  const scenes = playbackScenes.map(([scene, cadence]) => ({scene, cadence, pass:1}));
  const stress = scenes.find(s => s.cadence === 'stress');
  const regular = scenes.filter(s => s !== stress);
  return [stress, ...regular, {...stress, pass:2}].flatMap(({scene, cadence, pass}, i) => {
    const trial = {scene, cadence, pass, cpus, arm:'continue', refill:'normal'};
    const file = kind => scene + '-' + kind + '-' + pass + '.json';
    const order = [
      {...trial, target:'desktop', file:file('desktop')},
      {...trial, target:'emulatorjs-worker', file:file('worker')},
      {...trial, target:'emulatorjs-worker', file:file('sample'), sampled:true}
    ];
    return i % 2 ? order.reverse() : order;
  });
}

const close = (a, b) => Math.abs(a - b) < 0.001;
const valid = n => Number.isFinite(n) && n >= 0;

// The sampling weights are estimates. Every microsecond of the thread
// clock must still belong to one bucket, including unobserved work.
function checkWindow({fields, cpuMs, cpuProfile:p}) {
  if (!p || !Number.isSafeInteger(p.samples) || p.samples < 0 ||
      !Number.isSafeInteger(p.unsampledFields) || p.unsampledFields < 0 ||
      p.unsampledFields > fields || p.samples < fields - p.unsampledFields ||
      (p.samples === 0) !== (p.unsampledFields === fields) ||
      !valid(p.beforeEntryCpuMs) || Object.keys(p.estimatedMs ?? {}).length !== cpuGroups.length ||
      !cpuGroups.every(key => valid(p.estimatedMs[key])) ||
      (!p.samples && cpuGroups.some(k => k !== 'unknown' && p.estimatedMs[k] !== 0)) ||
      !close(cpuGroups.reduce((n,k) => n + p.estimatedMs[k], p.beforeEntryCpuMs), cpuMs))
    throw Error('Incomplete region CPU attribution');
}

export function regionProfile({all, periods}) {
  checkWindow(all);
  const p = all.cpuProfile;
  for (const period of periods) checkWindow(period.all);
  const sum = f => periods.reduce((n, period) => n + f(period.all.cpuProfile), 0);
  if (['samples','unsampledFields','beforeEntryCpuMs'].some(k => !close(sum(v => v[k]), p[k])) ||
      cpuGroups.some(k => !close(sum(v => v.estimatedMs[k]), p.estimatedMs[k])))
    throw Error('Different period and total region CPU attribution');
  const {functions, top1Ms, top10Ms, top100Ms} = p.fragments ?? {};
  const fragmentMs = p.estimatedMs.fragment;
  if (!Number.isSafeInteger(functions) || functions < 1 || functions > p.samples ||
      ![top1Ms, top10Ms, top100Ms].every(valid) || !(top1Ms > 0) ||
      top1Ms > top10Ms || top10Ms > top100Ms || top100Ms > fragmentMs + 0.001 ||
      top10Ms > 10 * top1Ms + 0.001 || top100Ms > 10 * top10Ms + 0.001 ||
      [[1, top1Ms], [10, top10Ms], [100, top100Ms]].some(([n, ms]) =>
        functions <= n && !close(ms, fragmentMs)))
    throw Error('Missing or inconsistent named fragment concentration');
  const percent = ms => 100 * ms / all.cpuMs;
  const shares = Object.fromEntries(cpuGroups.map(k => [k, percent(p.estimatedMs[k])]));
  return {cpuMs:all.cpuMs, samples:p.samples, unsampledFields:p.unsampledFields,
    percent:{...shares, beforeEntry:percent(p.beforeEntryCpuMs)}, functions,
    top1:percent(top1Ms), top10:percent(top10Ms), top100:percent(top100Ms)};
}
