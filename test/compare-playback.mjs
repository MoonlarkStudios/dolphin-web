// SPDX-License-Identifier: GPL-2.0-or-later
import {checkStartup} from './audio-startup.mjs';
import {checkRegionReplay, checkPlaybackStress, comparePlans} from './compare-regions.mjs';
import {cadenceFields, checkDisplay} from './compare-region-fe.mjs';

// Declare workload and order before launching the browser. The two single
// changes on A distinguish the individual effects from their interaction.
export const trials = [
  ['A','full','control','both'],
  ['B','full','both','control'],
  ['E','half','control','both'],
  ['C','half','both','control'],
  ['D','stress','control','both'],
  ['A','full','audio','gpu']
];

export const settings = new Map([
  ['control', ['off','observe']], ['both', ['on','serviced']],
  ['audio', ['off','serviced']], ['gpu', ['on','observe']]
]);

function checkWindow(row) {
  const g = row.guest;
  const sum = key => g.periods.reduce((n,p) => n + p[key], 0);
  if (g.warmup !== 300 || g.mask !== 0x8270000 || !Number.isSafeInteger(g.polls) || g.polls <= 0 ||
      g.thread.all.fields !== 1440 || !['fresh','duplicate'].every(k => {
        const group = g.thread.pictures[k];
        return group.observedSwaps === group.fields;
      }) ||
      (g.hash >>> 0) !== g.hash || ![0, 1].includes(g.fused) ||
      !g.periods.every(p => Number.isSafeInteger(p.ticks) && Math.abs(p.ticks - 1945944000) <= 81000 &&
        Number.isFinite(p.wallMs) && p.wallMs > 0) ||
      g.ticks !== sum('ticks') || g.wallMs !== sum('wallMs') ||
      g.guestSeconds !== g.ticks / 486000000 || row.seconds !== g.wallMs / 1000 ||
      row.speedPercent !== g.guestSeconds * 100 / row.seconds)
    throw Error('Inconsistent playback clock or controller evidence');
  const {audioUnderruns, firstFiveSeconds, display:d} = row.profile;
  if (row.profile.includesWarmup !== true || row.profile.captureVideo !== false ||
      !Number.isSafeInteger(audioUnderruns) || !Number.isSafeInteger(firstFiveSeconds) ||
      firstFiveSeconds < 0 || firstFiveSeconds > audioUnderruns ||
      !Number.isFinite(g.thread.all.wallMs) || g.thread.all.wallMs <= 0 ||
      Math.abs(d.newHz - d.new * 1000 / g.thread.all.wallMs) > 0.0051 || d.over50Ms > d.new + 1 ||
      !Number.isSafeInteger(d.validationScopes) || d.validationScopes <= 0 ||
      d.queue.noEncoder !== d.queue.rejected)
    throw Error('Incomplete playback diagnostics');
}

export function comparePlayback(row, reference, cadence, arm) {
  const config = settings.get(arm);
  if (!config || reference.target !== 'direct') throw Error('Expected a direct playback trial');
  const [split, audio] = config;
  const stress = cadence === 'stress';
  if (stress) checkPlaybackStress(row, reference);
  else checkRegionReplay(row, reference, 'on', 'region-fe', cadenceFields(cadence));
  comparePlans(row.preparation.prepared, reference.preparation.prepared);
  checkDisplay(row, 'bounded', true, split);
  checkWindow(row);
  const {audioUnderruns, firstFiveSeconds, display:d, startup:s} = row.profile;
  checkStartup(s, audio);
  if (s.epoch !== reference.profile.startup.epoch) throw Error('Different audio restore epochs');
  const q = d.queue;
  return {arm, fresh:row.guest.newPresents, duplicate:row.guest.thread.pictures.duplicate.fields,
    speedPercent:stress ? null : row.speedPercent, newPictures:d.new, gaps:d.over50Ms, drops:d.dropped,
    waitP99Ms:q.waitP99Ms, rejected:q.rejected, eligible:q.eligible, recovered:q.recovered,
    retired:q.retired, firstMs:s.firstSignal === null ? null : s.firstSignal / 48,
    targetMs:s.target / 48, prefillMs:s.prefill / 48, missingMs:s.underrunFrames / 48,
    longestGapMs:s.longestGap / 48, afterSignalMs:s.afterSignal / 48,
    signalMs:s.signalFrames / 48, quietMs:s.longestQuiet / 48, skips:s.skips, fills:s.fills,
    lateUnderruns:audioUnderruns - firstFiveSeconds};
}

export function compareSuite(read) {
  const references = new Map();
  const results = [];
  let browser;
  for (const [scene, cadence, ...arms] of trials) {
    for (const arm of arms) {
      const row = read(scene, arm);
      browser ??= row.browser;
      if (row.browser !== browser) throw Error('Different playback browsers');
      if (!references.has(scene)) references.set(scene, row);
      results.push({scene, ...comparePlayback(row, references.get(scene), cadence, arm)});
    }
  }
  return results;
}
