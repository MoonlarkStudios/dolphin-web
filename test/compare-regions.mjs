// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {compareGuest, standaloneVariants} from './guest.mjs';
import {checkPreparation, checkRegions} from './guest-regions.mjs';
import {checkPictures} from './desktop/metrics.mjs';
import {browserVariants} from '../scripts/browser-engine.mjs';

// Require complete preparation for this experiment. A valid partial plan in
// the player is not interchangeable with a fully admitted benchmark arm.
function directEvidence({guest, gpu, preparation}, mode) {
  const {regions:r, thread} = guest;
  const pictures = thread.pictures;
  if (guest.recovery !== false || guest.syncBudgetUs !== 0 || !thread.admission ||
      thread.all.cpuProfile || pictures?.fresh?.fields !== 1440 ||
      ['duplicate','noOutput','pending'].some(k => pictures[k]?.fields !== 0) ||
      !gpu?.direct || ['readbacks','missPipe','missBg','skipDraw'].some(k => gpu[k] !== 0))
    throw Error('Incomplete direct region trace');
  const {prepared:p, cold, warm} = preparation;
  if (cold !== undefined || warm !== undefined) throw Error('Unexpected standalone preparation');
  if (mode === 'off') {
    if (p !== undefined || r.queued || r.dropped || r.refused || r.hleRefused)
      throw Error('Unexpected direct region submission');
    return;
  }
  if (p?.state !== 'ready' ||
      !['modules','entries','codeBytes','bytes','total','compiled','deferred','ms']
        .every(k => Number.isSafeInteger(p[k]) && p[k] >= 0) ||
      ['stale','invalid','declined','refused'].some(k => p[k] !== 0) ||
      p.total !== p.compiled + p.deferred || p.compiled !== p.modules ||
      p.modules !== r.queued || p.modules !== r.installed || p.modules !== r.live ||
      p.codeBytes !== r.bytes || p.bytes <= p.codeBytes || p.entries !== r.mapped ||
      r.startMapped !== r.mapped || r.startLive !== r.live || r.dropped || r.refused || r.hleRefused)
    throw Error('Mismatched direct compilation and CPU installation');
}

// Compare one scene at a time. The input files are single benchmark records.
// The caller pins the disc, checkpoint and build across processes.
export function compareRegions(rows) {
  const reference = rows[0];
  const modes = ['off', 'on', 'on', 'off', 'diagnostic'];
  const direct = reference?.target === 'direct';
  if (direct) modes.push('diagnostic');
  if (rows.length !== modes.length) throw Error('Expected two region pairs and all diagnostics');
  let installed, plan;
  for (const [i, row] of rows.entries()) {
    const {preparation, guest, profile} = row;
    const mode = modes[i];
    const timed = mode !== 'diagnostic';
    const scan = direct && i === 5;
    const variant = scan ? 'region-modes' : 'regions';
    if (row.target !== reference.target || row.variant !== variant || preparation?.mode !== mode ||
        !['unlimited', 'sync-idle'].includes(row.control) || row.control !== reference.control ||
        !row.browser || row.browser !== reference.browser ||
        row.holdA !== true || (direct ? row.control !== 'sync-idle' : row.target !== 'webgpu' ||
          profile?.jitOffThread !== true) ||
        guest.dispatch !== (direct ? browserVariants : standaloneVariants).get(variant).mode ||
        guest.speed !== (direct || row.control === 'unlimited' ? 0 : 1) ||
        guest.syncOnIdle !== true || guest.mask !== reference.guest.mask ||
        !(guest.thread?.all.cpuMs > 0) || !(guest.wallMs > 0) ||
        (timed ? !(Number.isFinite(row.speedPercent) && row.speedPercent > 0) : row.speedPercent !== null))
      throw Error('Mismatched region replay configuration');
    checkPictures(row, true, reference);
    if (guest.fields !== 1440 || guest.newPresents !== guest.fields ||
        guest.periods.reduce((sum, p) => sum + p.newPresents, 0) !== guest.fields)
      throw Error('Incomplete region picture delivery');
    compareGuest(reference.guest, guest);
    const stats = guest.regions;
    checkRegions(stats, mode, scan);
    if (direct) {
      directEvidence(row, mode);
      if (mode !== 'off') {
        plan ??= preparation.prepared;
        if (['total','compiled','entries','deferred','bytes','codeBytes']
          .some(k => plan[k] !== preparation.prepared[k]))
          throw Error('Different direct region plans');
      }
      continue;
    }
    const {cold, warm} = preparation;
    checkPreparation(cold, true);
    if (['total', 'compiled', 'deferred', 'refused'].some(k => cold[k] !== reference.preparation.cold[k]))
      throw Error('Different region plans');
    if (mode === 'off') {
      if (warm !== undefined) throw Error('Unexpected warm cache load');
      continue;
    }
    checkPreparation(warm, false);
    installed ??= stats;
    if (warm.total !== cold.total || warm.loaded !== cold.compiled || warm.compiled ||
        stats.startQueued !== warm.loaded ||
        ['startInstalled', 'startBytes', 'startLive', 'startMapped', 'startRefused', 'startHleRefused']
          .some(k => stats[k] !== installed[k]))
      throw Error('Different warm region installations');
  }
  const diagnostic = rows[4].guest.regions;
  const pair = (off, on) => {
    const delta = (a, b) => 100 * (b / a - 1);
    return {cpuChangePercent:delta(off.thread.all.cpuMs, on.thread.all.cpuMs),
      wallChangePercent:delta(off.wallMs, on.wallMs)};
  };
  return {offFirst:pair(rows[0].guest, rows[1].guest), onFirst:pair(rows[3].guest, rows[2].guest),
    nonIdleRegionPercent:100 * diagnostic.regionCycles / (diagnostic.totalCycles - diagnostic.idleCycles)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trials = process.argv.slice(2).map(name => JSON.parse(readFileSync(name, 'utf8')));
  console.log(JSON.stringify(compareRegions(trials)));
}
