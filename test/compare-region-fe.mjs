// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {checkRegionReplay, comparePlans, regionDelta, regionShare} from './compare-regions.mjs';
import {checkSplit} from './display-queue.mjs';

export function cadenceFields(cadence) {
  if (cadence === 'full') return 1440;
  if (cadence === 'half') return 720;
  throw Error('Select full or half picture cadence before the replay');
}

export function checkDisplay({profile}, policy, requireReasons = false, split) {
  const d = profile?.display, q = d?.queue;
  if (!q || q.mode !== policy || !Number.isFinite(d.driftMs) || d.driftMs < 0 || d.driftMs > 1 ||
      !Number.isFinite(d.newHz) || d.newHz <= 0 || !Number.isSafeInteger(d.over50Ms) || d.over50Ms < 0 ||
      !Number.isFinite(q.waitP99Ms) || q.waitP99Ms < 0 || !Number.isSafeInteger(d.new) || d.new <= 0 ||
      !Number.isSafeInteger(d.repeat) || d.repeat < 0 || d.older !== 0 || d.unknown !== 0 ||
      !['shown','produced','queued','dropped','rejected','caughtUp','droppedNoBeginFrame','attempted',
        'presentNoPass'].every(k => Number.isSafeInteger(q[k]) && q[k] >= 0) ||
      q.shown !== d.new + d.repeat || q.dropped !== d.dropped || q.caughtUp > q.dropped ||
      q.produced > q.queued || !Number.isSafeInteger(q.waitingChange) || Math.abs(q.waitingChange) > 2 ||
      q.attempted !== q.queued + q.presentNoPass + q.rejected ||
      q.queued !== q.shown + q.dropped + q.droppedNoBeginFrame + q.waitingChange)
    throw Error('Unexpected or incomplete display queue evidence');
  checkSplit(q, split);
  if (split === undefined && profile.startup !== undefined)
    throw Error('Unexpected audio startup experiment');
  if (requireReasons || q.noEncoder !== undefined || q.kept !== undefined) {
    if (!Number.isSafeInteger(q.noEncoder) || q.noEncoder < 0 || q.noEncoder > q.rejected ||
        !Number.isSafeInteger(q.kept) || q.kept < 0 || q.kept > q.shown ||
        (policy === 'observe' && q.kept))
      throw Error('Missing or inconsistent display queue decisions');
  }
}

// Only the compiler changes. Its output can differ across variants, but
// must be identical in size and entry counts within each variant.
export function compareRegionFe(rows, cadence) {
  const fresh = cadenceFields(cadence);
  if (rows.length !== 6 || rows[0].target !== 'direct')
    throw Error('Expected two opposite-order direct pairs and both diagnostics');
  const variants = ['regions','region-fe','region-fe','regions','regions','region-fe'];
  const reasons = rows[0].profile?.display?.queue?.noEncoder !== undefined;
  const plans = new Map();
  for (const [i, row] of rows.entries()) {
    const variant = variants[i];
    checkRegionReplay(row, rows[0], i < 4 ? 'on' : 'diagnostic', variant, fresh);
    if (i < 4) {
      checkDisplay(row, 'observe');
      if ((row.profile.display.queue.noEncoder !== undefined) !== reasons)
        throw Error('Mismatched queue instrumentation');
    } else if (row.profile?.display) throw Error('Display probe on a diagnostic');
    const p = row.preparation.prepared;
    if (plans.has(variant)) comparePlans(plans.get(variant), p);
    plans.set(variant, p);
  }
  return {baselineFirst:regionDelta(rows[0].guest, rows[1].guest),
    candidateFirst:regionDelta(rows[3].guest, rows[2].guest),
    baselineShare:regionShare(rows[4].guest.regions), candidateShare:regionShare(rows[5].guest.regions)};
}

// Separate supplementary pairs hold the engine fixed and vary only the
// presenter. No timing result from this pair enters the compiler comparison.
export function compareQueue(rows, cadence) {
  const fresh = cadenceFields(cadence);
  if (rows.length !== 2 || rows[0].target !== 'direct')
    throw Error('Expected a direct presentation pair');
  for (const [i, row] of rows.entries()) {
    checkRegionReplay(row, rows[0], 'on', 'region-fe', fresh);
    checkDisplay(row, i ? 'bounded' : 'observe', true);
  }
  comparePlans(rows[0].preparation.prepared, rows[1].preparation.prepared);
  return rows.map(({profile:{display:d}}) => ({mode:d.queue.mode, new:d.new, newHz:d.newHz,
    gaps:d.over50Ms, drops:d.dropped, kept:d.queue.kept, rejected:d.queue.rejected,
    noEncoder:d.queue.noEncoder, waitP99Ms:d.queue.waitP99Ms}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [kind, cadence, ...paths] = process.argv.slice(2);
  if (kind !== 'compiler' && kind !== 'queue') throw Error('Use compiler or queue');
  const rows = paths.map(name => JSON.parse(readFileSync(name)));
  console.log(JSON.stringify((kind === 'compiler' ? compareRegionFe : compareQueue)(rows, cadence)));
}
