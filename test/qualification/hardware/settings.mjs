// SPDX-License-Identifier: GPL-2.0-or-later
// These are throughput targets relative to the same CPU mask with no
// contenders. They describe neither a CPU model nor a CPU time quota.
export const profiles = Object.freeze({
  reference:   {cores:4, target:100},
  midrange:    {cores:4, target:80},
  older:       {cores:4, target:65},
  budget:      {cores:4, target:50},
  constrained: {cores:2, target:65},
  stress:      {cores:2, target:50}
});
for (const profile of Object.values(profiles)) Object.freeze(profile);

function numbers(list) {
  if (typeof list !== 'string' || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(list))
    throw Error('Invalid CPU list');
  const ids = [];
  for (const part of list.split(',')) {
    const [a,b = a] = part.split('-').map(Number);
    if ((ids.length && a <= ids.at(-1)) || a > b || b > 65535) throw Error('Invalid CPU range');
    for (let i = a; i <= b; ++i) ids.push(i);
  }
  return ids;
}

export function cpuPlan(name, cpus, siblingsFor) {
  if (typeof name !== 'string' || !Object.hasOwn(profiles,name)) throw Error('Unknown CPU profile');
  const {cores,target} = profiles[name];
  const ids = numbers(cpus);
  if (ids.length !== cores) throw Error('Wrong number of selected CPUs');
  const siblings = ids.map(siblingsFor);
  const physical = new Set();
  siblings.forEach((group,i) => {
    const members = numbers(group);
    if (!members.includes(ids[i]) || members.some(n => physical.has(n)))
      throw Error('Expected distinct physical cores');
    for (const n of members) physical.add(n);
  });
  return {name,cpus,cores,target,ids,siblings,smt:[...physical].filter(n => !ids.includes(n))};
}

export function throughput(samples) {
  if (!Array.isArray(samples) || samples.length !== 3) throw Error('Incomplete CPU calibration');
  return samples.map(({iterations,ms}) => {
    if (!Number.isSafeInteger(iterations) || iterations <= 0 || !Number.isFinite(ms) || ms < 600)
      throw Error('Invalid throughput sample');
    return iterations * 1000 / ms;
  }).sort((a,b) => a-b)[1];
}

export function calibration(baseline, loaded) {
  const base = throughput(baseline), actual = throughput(loaded);
  return {baseline,loaded,base,actual,percent:100 * actual / base};
}

export function accuracy(target, before, after) {
  const delta = after.percent - before.percent;
  const baselineDrift = 100 * (after.base / before.base - 1);
  const onTarget = [before,after].every(r => Math.abs(r.percent - target) <= 5);
  const repeatable = Math.abs(delta) <= 5 && Math.abs(baselineDrift) <= 5;
  return {delta,baselineDrift,onTarget,repeatable};
}
