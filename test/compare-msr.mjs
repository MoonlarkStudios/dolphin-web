// SPDX-License-Identifier: GPL-2.0-or-later
import {checkReplay, pairs} from './compare-playback.mjs';
import {comparePlans, regionShare} from './compare-regions.mjs';
import {checkScheduler, schedulerTrials} from './compare-scheduler.mjs';

export const compilerProbes = new Map([['fe','region-fe'], ['msr','region-msr'], ['xer','region-xer']]);
export const compilerPairs = new Map([['region-msr',['fe','msr']], ['region-xer',['msr','xer']]]);

function checkCpu(thread) {
  // The trace counts microseconds. Periods subdivide the exact same fields.
  if (thread.periods?.length !== 6 || thread.periods.some(p => p.all.fields !== 240) ||
      ['cpuMs','wallMs'].some(key => {
        const values = thread.periods.map(p => p.all[key]);
        return values.some(n => !Number.isFinite(n) || n <= 0) ||
          Math.abs(values.reduce((a,b) => a + b) - thread.all[key]) > 0.001;
      }))
    throw Error('Incomplete compiler CPU trace');
}

// Reuse the same references across passes when checking persisted reports.
// Different compilers can change the plan, but a fixed compiler must reproduce it.
export function compilerComparison(candidate = 'region-msr') {
  const pair = compilerPairs.get(candidate);
  if (!pair) throw Error('Unknown compiler pair');
  const [base, probe] = pair;
  const xer = probe === 'xer';
  const orders = xer ? ['scheduler','diagnostic'] : ['forward','reverse','scheduler','diagnostic'];
  const diagnostics = xer ? ['D'] : ['D','ABCDE'];
  const references = new Map(), plans = new Map();
  let browser;
  return (read, {variant:campaign = candidate, order, scenes, affinity}) => {
    const diagnostic = order === 'diagnostic';
    const scheduled = order === 'scheduler';
    if (campaign !== candidate || !orders.includes(order) || scheduled !== (affinity !== undefined) ||
        (diagnostic ? !diagnostics.includes(scenes) : scenes !== 'ABCDE'))
      throw Error('Unknown compiler schedule');
    const orderPairs = order === 'reverse' ? pairs(probe, base) : pairs(base, probe);
    const trials = scheduled ? schedulerTrials(affinity, probe) :
      orderPairs.filter(([scene]) => scenes.includes(scene)).flatMap(([scene, cadence, ...arms]) =>
        arms.map(arm => ({scene, cadence, arm})));
    return trials.map(({scene, cadence, arm, cpus, suffix, pass}) => {
      const row = read(scene, arm, suffix, cpus);
      const {guest:g, profile, preparation:{prepared:p}} = row;
      const variant = compilerProbes.get(arm);
      browser ??= row.browser;
      if (row.target !== 'direct' || row.browser !== browser || profile?.display !== undefined ||
          scheduled !== (g.thread?.scheduler !== undefined) || scheduled !== (g.thread?.repeatContext !== undefined) ||
          profile?.startup !== undefined || diagnostic !== (g.regions?.transitions !== undefined) ||
          (xer && diagnostic && !g.regions?.boundaries))
        throw Error('Different compiler playback probes');
      if (!references.has(scene)) references.set(scene, row);
      checkReplay(row, references.get(scene), cadence, variant, diagnostic ? 'diagnostic' : 'on');
      checkCpu(g.thread);
      const key = scene + '-' + arm;
      if (plans.has(key)) comparePlans(plans.get(key), p);
      plans.set(key, p);
      const {chainMissing, chainBreaks, transitions, boundaries, calls, stops, notEntry, chained} = g.regions;
      return {scene, order, arm, variant, fresh:g.newPresents, duplicate:g.thread.pictures.duplicate.fields,
        modules:p.modules, entries:p.entries, codeBytes:p.codeBytes,
        speedPercent:scheduled || diagnostic || cadence === 'stress' ? null : row.speedPercent,
        ...(scheduled && checkScheduler(g.thread, cpus)),
        ...(xer && scheduled && {pass}),
        ...(xer && diagnostic && {calls, stops, notEntry, chained}),
        ...(diagnostic ? {chainMissing, chainBreaks, transitions, ...(boundaries && {boundaries}),
          nonIdleRegionPercent:regionShare(g.regions)} :
          {cpuMs:g.thread.all.cpuMs, wallMs:g.wallMs, prepareMs:p.ms})};
    });
  };
}
