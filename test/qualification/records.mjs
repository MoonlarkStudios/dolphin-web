// SPDX-License-Identifier: GPL-2.0-or-later
import {isDeepStrictEqual as same} from 'node:util';
import {accuracy,calibration,cpuPlan,profiles} from './hardware/settings.mjs';
import {validatePictureInterval} from './pipeline.mjs';
import {validateWarmup} from './romd/warmup.mjs';

export const check = ok => { if (!ok) throw Error('Invalid qualification record'); };
export const count = n => Number.isSafeInteger(n) && n >= 0;
export const finite = n => Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER;
const duration = n => finite(n) && n >= 0;
export const positive = n => duration(n) && n > 0;
const speed = g => 100000*g.guestSeconds/g.elapsedMs;
const levels = ['smoke','compatibility','endurance','performance','release'];

// Recompute calibration, including the pre/post order and actual mask.
// Keep missed targets and interference visible in individual results.
function equipment({hardware:h,profile}) {
  let index = 0;
  check(h?.method === 'worker-wasm-v1' && typeof h.cpus === 'string' &&
    Array.isArray(h.siblings) && h.siblings.every(s => typeof s === 'string'));
  const plan = cpuPlan(profile,h.cpus,() => h.siblings[index++]);
  check(Object.keys(plan).every(k => same(h[k],plan[k])));
  const contenders = h.target === 100 ? 0 : h.cores;
  check(h.contenders === contenders && h.contendersStopped === true);
  for (const c of [h.before,h.after]) {
    const measured = calibration(c.baseline,c.loaded);
    check(positive(measured.percent) && ['base','actual','percent'].every(k => c[k] === measured[k]));
  }
  const flags = accuracy(h.target,h.before,h.after);
  check(Object.keys(flags).every(k => h[k] === flags[k]));
  const {before,run,after} = h.observed;
  const windows = [before,run,after];
  for (const w of windows) {
    check(w.affinityVerified === true && count(w.workerPolls) && w.workerPolls >= 2 &&
      count(w.polls) && w.polls >= w.workerPolls && positive(w.maxWorkerMs) &&
      Array.isArray(w.aggregateQuotas) && w.aggregateQuotas.every(positive) &&
      Array.isArray(w.contenderPercent) && w.contenderPercent.length === contenders &&
      w.contenderPercent.every(duration) && duration(w.unaccountedPercent) &&
      (h.smt.length ? duration(w.smtBusyPercent) : w.smtBusyPercent === null));
  }
  const pressure = contenders ? run.contenderPercent.every(positive) : null;
  const residual = Math.max(...windows.map(w => w.unaccountedPercent));
  const sibling = h.smt.length ? Math.max(...windows.map(w => w.smtBusyPercent)) : null;
  const i = h.isolation;
  check(h.noQuota === windows.every(w => !w.aggregateQuotas.length) &&
    i.affinityVerified === true && i.pressureObserved === pressure &&
    i.lowResidual === (residual <= 5) && i.lowSiblingActivity === ((sibling ?? 0) <= 5));
  return {plan,residual,sibling,pressure,clean:flags.onTarget && flags.repeatable && h.noQuota &&
    i.lowResidual && i.lowSiblingActivity && pressure !== false};
}

export function examine(row) {
  check(row?.schemaVersion === 1 && levels.includes(row.level) &&
    ['release','baseline','rust'].includes(row.variant) &&
    row.version === (row.variant === 'release' ? '4.2.3-5' : '4.2.3-12') &&
    typeof row.suite === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.suite) &&
    typeof row.identity === 'string' && /^[a-f0-9]{64}$/.test(row.identity) &&
    typeof row.browser === 'string' && /^\d+(\.\d+){3}$/.test(row.browser) &&
    typeof row.profile === 'string' && Object.hasOwn(profiles,row.profile) &&
    typeof row.diagnostics === 'boolean' && (count(row.position) || row.position === -1) &&
    count(row.seconds) && row.seconds > 0 &&
    [row.selectMs,row.launchMs,row.readyMs,row.restoreMs].every(duration) &&
    Array.isArray(row.windows) && typeof row.restored === 'boolean');
  if (row.pipeline !== undefined) validatePictureInterval(row);
  validateWarmup(row);
  const endurance = row.level === 'endurance';
  check(row.windows.length === (endurance ? Math.ceil(row.seconds/60) : 0));
  // In endurance records report is the last window, not an additional
  // cumulative interval. The thread clock brackets all of them.
  if (endurance) check(same(row.report,row.windows.at(-1)));
  const windows = endurance ? row.windows : [row.report];
  if (row.motionEnabled !== undefined)
    check(windows.every(w => row.motionEnabled === !!w.motion) && (!row.motionEnabled || row.diagnostics));
  let guest = 0;
  for (const w of windows) {
    const g = w?.guest;
    check(positive(g?.elapsedMs) && positive(g.guestSeconds) && positive(g.speedPercent) &&
      g.speedPercent === speed(g) && count(g.xfbOutputs));
    guest += g.guestSeconds;
  }
  check(row.cpuMs === null ? row.cpuPerGuestSecond === null :
    positive(row.cpuMs) && positive(row.cpuPerGuestSecond) && row.cpuPerGuestSecond === row.cpuMs/guest);
  return {row,windows,guest,...equipment(row)};
}

export function active(w) {
  return w?.started === true && w.active === true && w.visible === true && w.paused === false &&
    !w.hidden && !w.resets && !w.fenceFailures;
}

export const number = (v,digits = 1) => finite(v) ? v.toFixed(digits) : '-';

export function table(header,rows) {
  const matrix = [header,...rows];
  const widths = header.map((_,i) => Math.max(...matrix.map(row => row[i].length)));
  return matrix.map(row => row.map((v,i) => v.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}
