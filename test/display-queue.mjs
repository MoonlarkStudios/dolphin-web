// SPDX-License-Identifier: GPL-2.0-or-later
// Only applied to the instrumented replay in the local Playwright context.
import {recoverSplit} from './display-split.mjs';

export function queueMode(mode, display) {
  if (mode === undefined) return;
  if (!display || !['observe', 'bounded'].includes(mode))
    throw Error('Use BENCH_QUEUE=observe|bounded with BENCH_DISPLAY=1');
  return mode;
}

// Never hold a single picture or override the existing paced and late paths.
// With two waiting, leave the oldest eligible for one more normal refresh.
export function preferOldest(decision, waiting, age, refresh) {
  return decision === 'unpaced' && waiting === 2 && Number.isFinite(refresh) &&
    refresh > 0 && age >= 0 && age <= Math.min(25, refresh * 1.5) ? 'due' : decision;
}

export function traceQueue(source, mode, split) {
  queueMode(mode, true);
  if (split !== undefined && (mode !== 'bounded' || !['off', 'on'].includes(split)))
    throw Error('Use BENCH_SPLIT=off|on with BENCH_QUEUE=bounded');
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected replay queue source');
    source = source.replace(needle, () => replacement);
  }
  const call = 'wgpuGamePacer.due(frame, t, refreshMs)';
  if (mode === 'bounded')
    replace(call, 'boundedDecision(' + call + ', frame, refreshMs)');
  replace('self._wgPresentRejectedLogCount =',
    'if (rejectionReason === "no-command-encoder") ++noEncoder;\n            self._wgPresentRejectedLogCount =');
  replace('reportPresentation(kind);', 'reportPresentation(kind, performance.now() - f.at);');
  replace('function reportPresentation(kind) {', 'function reportPresentation(kind, waitMs) {');
  replace('dropped:wgpuVsync.stats.dropped,', `dropped:wgpuVsync.stats.dropped,
    queue:{waitMs, kept, noEncoder, waiting:wgpuVsync.waiting, ...wgpuVsync.stats,
      produced:wgpuNewFrames.producedTotal, attempted:self._wgPresentCount,
      rejected:self._wgPresentRejectedLogCount || 0${split ? `,
      split:"${split}", eligible:split.eligible, recovered:split.recovered, retired:split.retired,
      noProof:split.noProof, nonAdjacent:split.nonAdjacent` : ''}},`);
  source += '\nlet kept = 0, noEncoder = 0;\n';
  if (mode === 'bounded') source += preferOldest.toString() + `
function boundedDecision(decision, frame, refresh) {
  if (frame.tick >= wgpuVsyncTick - 1) return decision;
  const next = preferOldest(decision, wgpuVsync.waiting, performance.now() - frame.at, refresh);
  if (next !== decision) ++kept;
  return next;
}`;
  return split ? recoverSplit(source, split === 'on') : source;
}

const reasons = ['eligible','recovered','retired','noProof','nonAdjacent'];
export function checkSplit(q, mode) {
  if (mode === undefined && q.split === undefined && reasons.every(k => q[k] === undefined)) return;
  if (!['off','on'].includes(mode) || q.split !== mode ||
      reasons.some(k => !Number.isSafeInteger(q[k]) || q[k] < 0) ||
      q.eligible + q.noProof + q.nonAdjacent !== q.noEncoder + q.recovered ||
      q.recovered !== (mode === 'on' ? q.eligible : 0) || q.recovered > q.queued ||
      q.retired > q.recovered)
    throw Error('Inconsistent split presentation evidence');
}

export function queueSummary(frames) {
  const keys = ['queued','shown','caughtUp','dropped','droppedNoBeginFrame',
    'presentNoPass','produced','attempted','rejected','kept','noEncoder'];
  const waits = [];
  const base = frames[0].queue;
  const split = base?.split;
  if (split) keys.push(...reasons);
  let prior = base;
  for (const [i, {queue:q, dropped}] of frames.entries()) {
    if (!q || !Number.isFinite(q.waitMs) || q.waitMs < 0 || q.dropped !== dropped ||
        !Number.isSafeInteger(q.waiting) || q.waiting < 0 || q.waiting > 2 ||
        keys.some(k => !Number.isSafeInteger(q[k]) || q[k] < 0 || q[k] < prior[k]))
      throw Error('Invalid display queue samples');
    checkSplit(q, split);
    if (i) {
      if (q.shown !== prior.shown + 1 || q.produced - prior.produced > q.queued - prior.queued ||
          q.noEncoder - prior.noEncoder > q.rejected - prior.rejected || q.kept - prior.kept > 1 ||
          (split && (q.recovered - prior.recovered > q.queued - prior.queued ||
            q.retired - prior.retired > q.recovered - prior.recovered)))
        throw Error('Inconsistent display queue progression');
      waits.push(q.waitMs);
    }
    prior = q;
  }
  const totals = Object.fromEntries(keys.map(k => [k, prior[k] - base[k]]));
  const waitingChange = prior.waiting - base.waiting;
  if (!waits.length || totals.shown !== waits.length || totals.caughtUp > totals.dropped ||
      totals.queued !== totals.shown + totals.dropped + totals.droppedNoBeginFrame + waitingChange ||
      totals.attempted !== totals.queued + totals.presentNoPass + totals.rejected)
    throw Error('Unaccounted display queue work');
  waits.sort((a,b) => a-b);
  return {...totals, ...(split && {split}), waitingChange, waitP99Ms:waits[Math.ceil(waits.length * 0.99) - 1]};
}
