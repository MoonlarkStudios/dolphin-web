// SPDX-License-Identifier: GPL-2.0-or-later
import {summarizeTurns} from './guest-admission.mjs';

// These are VI outcomes, not rendered pixels. A duplicate means the
// presenter retained the same XFB ID, including any explicit stale hold.
// Count video copies both between CPU boundaries and between video swaps.
// Neither count says which XFB received the copy.
const names = ['fresh', 'duplicate', 'beforeFresh', 'beforeDuplicate'];
const duplicate = row => row.interval.picture.kind === 'duplicate';

export function summarizeRepeats(rows, groups) {
  const spacing = {firstDuplicate:duplicate(rows[0]), lastDuplicate:duplicate(rows.at(-1)),
    adjacent:0, everyOther:0, longer:0};
  let prior;
  for (const [i, row] of rows.entries()) {
    if (!duplicate(row)) continue;
    if (prior !== undefined) {
      const gap = i - prior;
      if (gap === 1) ++spacing.adjacent;
      else if (gap === 2) ++spacing.everyOther;
      else ++spacing.longer;
    }
    prior = i;
  }
  return {spacing, ...Object.fromEntries(names.map(name => [name, cohort(groups[name])]))};
}

function cohort(rows) {
  const resumed = rows.filter(r => r.resumed);
  const copies = n => rows.filter(r => r.interval.picture.copies === n).length;
  const zeroCopies = copies(0), oneCopy = copies(1);
  const scanout = {sameTarget:0, noCopy:0, sameWithoutCopy:0, multipleCopies:0};
  for (const {interval:{picture:p}} of rows) {
    check(typeof p.sameTarget === 'boolean' && count(p.betweenSwaps));
    if (p.sameTarget) ++scanout.sameTarget;
    if (!p.betweenSwaps) ++scanout.noCopy;
    if (!p.betweenSwaps && p.sameTarget) ++scanout.sameWithoutCopy;
    if (p.betweenSwaps > 1) ++scanout.multipleCopies;
  }
  return {fields:rows.length, zeroCopies, oneCopy, multipleCopies:rows.length - zeroCopies - oneCopy, scanout,
    continuous:timing(rows.filter(r => !r.resumed)), resumed:timing(resumed),
    admission:summarizeTurns(resumed.map(r => r.turn))};
}

function timing(rows) {
  const wallMs = rows.reduce((n, r) => n + r.wall, 0);
  const cpuMs = rows.reduce((n, r) => n + r.cpu, 0);
  return {fields:rows.length, wallMs, cpuMs, offCpuMs:wallMs - cpuMs};
}

const delays = ['priorTurnMs', 'plannedMs', 'overshootMs', 'inTurnMs', 'resetMs'];
const counts = ['resumed', 'matched', 'resets', 'beforeStop'];
const count = n => Number.isSafeInteger(n) && n >= 0;
// Re-summing milliseconds changes floating point order. Tolerance is
// well below one microsecond, the resolution of the trace marks.
const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6;

function check(valid) {
  if (!valid) throw Error('Inconsistent guest repeat context');
}

// A complete outcome at every field is required to infer spacing.
// Default picture traces continue to report pending and no-output VIs.
export function validateRepeatContext({all, admission, pictures:p, repeatContext:r}) {
  check(r?.spacing && all?.fields > 0 && admission?.all &&
    p?.pending?.fields === 0 && p.noOutput?.fields === 0);
  const {firstDuplicate, lastDuplicate, adjacent, everyOther, longer} = r.spacing;
  check(typeof firstDuplicate === 'boolean' && typeof lastDuplicate === 'boolean' &&
    [adjacent, everyOther, longer].every(count) &&
    adjacent + everyOther + longer === Math.max(0, p.duplicate.fields - 1) &&
    (!p.duplicate.fields || everyOther + 2 * longer + Number(!firstDuplicate) +
      Number(!lastDuplicate) <= p.fresh.fields) &&
    p.beforeDuplicate.fields === p.duplicate.fields - Number(firstDuplicate) &&
    p.beforeFresh.fields === p.fresh.fields - Number(!firstDuplicate) &&
    p.afterDuplicate.fields === p.duplicate.fields - Number(lastDuplicate) &&
    p.afterFresh.fields === p.fresh.fields - Number(!lastDuplicate));
  for (const name of names) {
    const group = r[name], picture = p[name];
    check(group?.fields === picture.fields && group.fields === picture.observedSwaps);
    const {fields, zeroCopies, oneCopy, multipleCopies, continuous, resumed, admission:a} = group;
    const s = group.scanout;
    check(s && [s.sameTarget, s.noCopy, s.sameWithoutCopy, s.multipleCopies].every(count) &&
      s.noCopy + s.multipleCopies <= fields && s.sameWithoutCopy <= Math.min(s.sameTarget, s.noCopy) &&
      s.noCopy + s.sameTarget - s.sameWithoutCopy <= fields);
    check([fields, zeroCopies, oneCopy, multipleCopies].every(count) &&
      zeroCopies + oneCopy + multipleCopies === fields &&
      (multipleCopies ? oneCopy + 2 * multipleCopies <= picture.copies : oneCopy === picture.copies));
    for (const t of [continuous, resumed]) {
      check(count(t?.fields) && Number.isFinite(t.wallMs) && Number.isFinite(t.cpuMs) && t.cpuMs >= 0 &&
        (t.fields ? t.wallMs > 0 : t.wallMs === 0 && t.cpuMs === 0) &&
        close(t.wallMs - t.cpuMs, t.offCpuMs));
    }
    check(continuous.fields + resumed.fields === fields && resumed.fields === picture.resumed &&
      (resumed.fields > 0) === !!picture.restart &&
      close(continuous.wallMs + resumed.wallMs, picture.wallMs) &&
      close(continuous.cpuMs + resumed.cpuMs, picture.cpuMs) &&
      close(continuous.offCpuMs + resumed.offCpuMs, picture.offCpuMs) &&
      close(resumed.wallMs, picture.beforeResumeMs + (picture.restart?.totalMs ?? 0) +
        (picture.restart?.afterEntryWallMs ?? 0)));
    check(a?.resumed === resumed.fields && counts.every(k => count(a[k])) &&
      a.matched + a.resets === a.resumed && a.beforeStop <= a.matched &&
      delays.every(k => Number.isFinite(a[k]) && a[k] >= 0) &&
      (a.resets || !a.resetMs) &&
      close(delays.reduce((n, k) => n + a[k], 0), picture.beforeResumeMs) &&
      (a.matched ? Number.isFinite(a.p95OvershootMs) && a.p95OvershootMs >= 0 &&
        a.p95OvershootMs <= a.overshootMs : a.p95OvershootMs === null && close(a.resetMs, picture.beforeResumeMs)));
  }
  for (const k of ['fields', 'resumed', 'wallMs', 'cpuMs', 'offCpuMs', 'beforeResumeMs'])
    check(close(p.fresh[k] + p.duplicate[k], all[k]));
  for (const k of [...counts, ...delays])
    check(close(r.fresh.admission[k] + r.duplicate.admission[k], admission.all[k]));
}
