// SPDX-License-Identifier: GPL-2.0-or-later
import {summarizeTurns} from './guest-admission.mjs';

// These are VI outcomes, not rendered pixels. A duplicate means the
// presenter retained the same XFB ID, including any explicit stale hold.
// Count video copies both between CPU boundaries and between video swaps.
// Neither count says which XFB received the copy.
const names = ['fresh', 'duplicate', 'beforeFresh', 'beforeDuplicate'];
const duplicate = row => row.interval.picture.kind === 'duplicate';

export function summarizeRepeats(rows, groups, periodFields) {
  const spacing = {firstDuplicate:duplicate(rows[0]), lastDuplicate:duplicate(rows.at(-1)),
    adjacent:0, everyOther:0, longer:0};
  const periodDuplicates = Array(rows.length / periodFields).fill(0);
  const gaps = new Map();
  const fresh = {noPriorCopy:emptyPair(), priorCopy:emptyPair()};
  const repeated = {noPriorCopy:emptyPair(), priorCopy:emptyPair()};
  let prior;
  for (const [i, row] of rows.entries()) {
    if (i) recordPair(duplicate(row) ? repeated : fresh, rows[i - 1], row.interval.picture, rows[i - 2]);
    if (!duplicate(row)) continue;
    ++periodDuplicates[Math.floor(i / periodFields)];
    if (prior !== undefined) {
      const gap = i - prior;
      gaps.set(gap, (gaps.get(gap) ?? 0) + 1);
      if (gap === 1) ++spacing.adjacent;
      else if (gap === 2) ++spacing.everyOther;
      else ++spacing.longer;
    }
    prior = i;
  }
  const pairs = {periodDuplicates, gaps:[...gaps].sort(([a], [b]) => a - b), fresh, duplicate:repeated};
  return {spacing, pairs, ...Object.fromEntries(names.map(name => [name, cohort(groups[name])]))};
}

function emptyPair() {
  return {fields:0, priorResumed:0, priorSlow:0, priorBehind:0,
    sameWithCopy:0, sameWithoutCopy:0, changedWithCopy:0, changedWithoutCopy:0,
    twoBack:{fields:0, resumed:0, slow:0, behind:0, cpuMs:0, wallMs:0, beforeResumeMs:0}};
}

// Group the current swap by the preceding CPU interval, including pairs
// across period boundaries. A missing predecessor stays outside the count.
// The earlier field can expose a stall before a short, continuous pair.
function recordPair(outcome, prior, swap, earlier) {
  const p = prior.interval.picture;
  const pair = p.copies === 0 ? outcome.noPriorCopy : outcome.priorCopy;
  ++pair.fields;
  if (prior.resumed) ++pair.priorResumed;
  if (prior.slow) ++pair.priorSlow;
  if (p.behind) ++pair.priorBehind;
  if (swap.sameTarget) ++pair[swap.betweenSwaps ? 'sameWithCopy' : 'sameWithoutCopy'];
  else ++pair[swap.betweenSwaps ? 'changedWithCopy' : 'changedWithoutCopy'];
  if (!earlier) return;
  const t = pair.twoBack;
  ++t.fields;
  if (earlier.resumed) ++t.resumed;
  if (earlier.slow) ++t.slow;
  if (earlier.interval.picture.behind) ++t.behind;
  t.cpuMs += earlier.cpu;
  t.wallMs += earlier.wall;
  t.beforeResumeMs += earlier.before;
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
export function validateRepeatContext({all, admission, pictures:p, repeatContext:r, periods},
  {requirePairs = false} = {}) {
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
  // Scheduler captures predating paired observations lack this section.
  if (requirePairs || r.pairs !== undefined) validatePairs(r, p, periods, all);
}

function validatePairs(r, p, periods, all) {
  const {fields} = all;
  const {periodDuplicates:d, gaps} = r.pairs ?? {};
  const {firstDuplicate:first, lastDuplicate:last, adjacent, everyOther, longer} = r.spacing;
  check(Array.isArray(d) && Array.isArray(gaps) && Array.isArray(periods) &&
    d.length === periods.length && d.length > 0);
  let duplicates = 0, total = 0;
  for (const [i, n] of d.entries()) {
    const size = periods[i]?.all?.fields;
    check(count(size) && size > 0 && count(n) && n <= size);
    if (!i) check(first ? n > 0 : n < size);
    if (i === d.length - 1) check(last ? n > 0 : n < size);
    duplicates += n;
    total += size;
  }
  check(total === fields && duplicates === r.duplicate.fields);
  let previous = 0, span = 0, sparse = 0;
  for (const entry of gaps) {
    check(Array.isArray(entry) && entry.length === 2);
    const [gap, n] = entry;
    check(count(gap) && gap > previous && count(n) && n > 0);
    previous = gap;
    span += gap * n;
    if (gap > 2) sparse += n;
  }
  const histogram = new Map(gaps);
  check((histogram.get(1) ?? 0) === adjacent && (histogram.get(2) ?? 0) === everyOther &&
    sparse === longer && (!duplicates || span <= fields - 1 - Number(!first) - Number(!last)) &&
    (!(first && last) || span === fields - 1));

  const earlier = {fields:0, slow:0, resumed:0, behind:0, wallMs:0, cpuMs:0, beforeResumeMs:0};
  for (const [name, before] of [['fresh', 'beforeFresh'], ['duplicate', 'beforeDuplicate']]) {
    const {noPriorCopy:a, priorCopy:b} = r.pairs[name] ?? {};
    const {scanout:s, fields:n} = r[name];
    const swaps = {sameWithoutCopy:s.sameWithoutCopy, sameWithCopy:s.sameTarget - s.sameWithoutCopy,
      changedWithoutCopy:s.noCopy - s.sameWithoutCopy,
      changedWithCopy:n - s.sameTarget - s.noCopy + s.sameWithoutCopy};
    for (const cell of [a, b]) {
      const t = cell?.twoBack;
      check(count(cell?.fields) && count(t?.fields) && t.fields <= cell.fields);
      check(Object.keys(swaps).every(k => count(cell[k])) &&
        Object.keys(swaps).reduce((sum, k) => sum + cell[k], 0) === cell.fields);
      check([cell.priorResumed, cell.priorSlow, cell.priorBehind].every(x => count(x) && x <= cell.fields) &&
        [t.resumed, t.slow, t.behind].every(x => count(x) && x <= t.fields) &&
        [t.cpuMs, t.wallMs, t.beforeResumeMs].every(x => Number.isFinite(x) && x >= 0) &&
        t.beforeResumeMs <= t.wallMs && (t.resumed || !t.beforeResumeMs) &&
        (t.fields ? t.wallMs > 0 : !t.wallMs && !t.cpuMs));
      for (const key of Object.keys(earlier)) earlier[key] += t[key];
    }
    // Only the first swap can be absent from the paired observations.
    check(a.fields === r[before].zeroCopies && a.fields + b.fields === r[before].fields &&
      a.priorResumed + b.priorResumed === p[before].resumed &&
      a.priorSlow + b.priorSlow === p[before].slowFields &&
      a.priorBehind + b.priorBehind === p[before].behind &&
      Object.keys(swaps).every(k => a[k] + b[k] <= swaps[k]));
  }
  // Every field except the final two occurs in precisely one earlier cohort.
  check(earlier.fields === Math.max(0, fields - 2));
  for (const [key, source] of [['slow','slowFields'], ['resumed','resumed'], ['behind','behind']]) {
    const remainder = p.fresh[source] + p.duplicate[source] - earlier[key];
    check(remainder >= 0 && remainder <= fields - earlier.fields);
  }
  for (const key of ['wallMs','cpuMs','beforeResumeMs'])
    check(earlier[key] <= all[key] || close(earlier[key], all[key]));
}
