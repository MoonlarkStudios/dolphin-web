// SPDX-License-Identifier: GPL-2.0-or-later
const statuses = ['continued','notEntry','stops','guestReturn','xer','msr','budget','staticExit','unknown'];
const guard = ['soOnly','pendingOnly','both','invalid','external','decrementer','bothInterrupts',
  'otherPending','pendingEE'];
const projection = ['total','userMode','sameMsr','eeOnly','otherMsr','translationChange','pending',
  'restoredEE','sameTarget','otherTarget','firstTarget','unaligned','mappedTarget'];
const execution = ['total','userMode','pending','matched','msrMismatch','npcMismatch'];

function counts(row, keys, nested = []) {
  return row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === keys.length + nested.length &&
    nested.every(k => Object.hasOwn(row, k)) &&
    keys.every(k => Object.hasOwn(row, k) && Number.isSafeInteger(row[k]) && row[k] >= 0);
}

export function checkReturns(regions) {
  const {returns:c, calls, notEntry, stops, chainMissing, chainBudget, chainRefused} = regions;
  // One terminal status per outer invocation. Successful chains stay within that invocation.
  if (!counts(c, statuses, ['xerGuard','rfi','executedRfi']) || c.unknown ||
      statuses.reduce((n, key) => n + c[key], 0) !== calls ||
      c.stops !== stops || c.notEntry !== notEntry ||
      c.continued !== chainMissing + chainBudget + chainRefused)
    throw Error('Invalid region returns');

  const {xerGuard:x, rfi:r, executedRfi:e} = c;
  if (!counts(x, guard) || x.invalid || x.soOnly + x.pendingOnly + x.both !== c.xer ||
      x.external + x.decrementer + x.bothInterrupts + x.otherPending !== x.pendingOnly + x.both ||
      x.pendingEE > x.pendingOnly + x.both)
    throw Error('Invalid XER guard counters');

  if (!counts(r, projection) || r.total > chainMissing ||
      r.sameMsr + r.eeOnly + r.otherMsr !== r.total || r.translationChange > r.otherMsr ||
      r.sameTarget + r.otherTarget + r.firstTarget !== r.total || r.firstTarget !== Number(r.total > 0) ||
      Math.max(r.userMode,r.pending,r.restoredEE,r.unaligned,r.mappedTarget) > r.total)
    throw Error('Invalid rfi projection');

  // The interpreter can enter via other paths. A privileged instruction can
  // miss both predictions, so its two mismatch counts may overlap.
  if (!counts(e, execution) || e.pending > e.total)
    throw Error('Invalid rfi execution counters');
  const mismatched = e.total - e.userMode - e.matched;
  if (mismatched < Math.max(e.msrMismatch,e.npcMismatch) ||
      mismatched > e.msrMismatch + e.npcMismatch)
    throw Error('Invalid rfi execution outcomes');
}
