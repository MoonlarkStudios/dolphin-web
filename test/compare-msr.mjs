// SPDX-License-Identifier: GPL-2.0-or-later
import {checkReplay, pairs} from './compare-playback.mjs';
import {comparePlans, regionShare} from './compare-regions.mjs';

export const msrProbes = new Map([['fe','region-fe'], ['msr','region-msr']]);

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
export function msrComparison() {
  const references = new Map(), plans = new Map();
  let browser;
  return (read, {order, scenes}) => {
    const diagnostic = order === 'diagnostic';
    if (!['forward','reverse','diagnostic'].includes(order) ||
        (scenes !== 'ABCDE' && !(diagnostic && scenes === 'D')))
      throw Error('Unknown compiler schedule');
    const schedule = order === 'reverse' ? pairs('msr','fe') : pairs('fe','msr');
    const rows = [];
    for (const [scene, cadence, ...arms] of schedule) {
      if (!scenes.includes(scene)) continue;
      for (const arm of arms) {
        const row = read(scene, arm);
        const {guest:g, profile, preparation:{prepared:p}} = row;
        const variant = msrProbes.get(arm);
        browser ??= row.browser;
        if (row.target !== 'direct' || row.browser !== browser || profile?.display !== undefined ||
            profile?.startup !== undefined || diagnostic !== (g.regions?.transitions !== undefined))
          throw Error('Different compiler playback probes');
        if (!references.has(scene)) references.set(scene, row);
        checkReplay(row, references.get(scene), cadence, variant, diagnostic ? 'diagnostic' : 'on');
        checkCpu(g.thread);
        const key = scene + '-' + arm;
        if (plans.has(key)) comparePlans(plans.get(key), p);
        plans.set(key, p);
        const {chainMissing, chainBreaks, transitions, boundaries} = g.regions;
        rows.push({scene, order, arm, variant, fresh:g.newPresents, duplicate:g.thread.pictures.duplicate.fields,
          modules:p.modules, entries:p.entries, codeBytes:p.codeBytes,
          speedPercent:diagnostic || cadence === 'stress' ? null : row.speedPercent,
          ...(diagnostic ? {chainMissing, chainBreaks, transitions, ...(boundaries && {boundaries}),
            nonIdleRegionPercent:regionShare(g.regions)} :
            {cpuMs:g.thread.all.cpuMs, wallMs:g.wallMs, prepareMs:p.ms})});
      }
    }
    return rows;
  };
}
