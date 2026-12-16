// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {compareGuest, standaloneVariants} from './guest.mjs';
import {checkPreparation, checkRegions} from './guest-regions.mjs';
import {checkPictures} from './desktop/metrics.mjs';

// Compare one scene at a time. The input files are single benchmark records.
// The caller pins the disc, checkpoint and build across processes.
export function compareRegions(rows) {
  const reference = rows[0];
  const modes = ['off', 'on', 'on', 'off', 'diagnostic'];
  if (rows.length !== modes.length) throw Error('Expected two region pairs and one diagnostic');
  let installed;
  for (const [i, row] of rows.entries()) {
    const {preparation, guest, profile} = row;
    const mode = modes[i];
    const timed = mode !== 'diagnostic';
    if (row.target !== 'webgpu' || row.variant !== 'regions' || preparation?.mode !== mode ||
        !['unlimited', 'sync-idle'].includes(row.control) || row.control !== reference.control ||
        !row.browser || row.browser !== reference.browser ||
        row.holdA !== true || profile?.jitOffThread !== true ||
        guest.dispatch !== standaloneVariants.get('regions').mode ||
        guest.speed !== (row.control === 'unlimited' ? 0 : 1) ||
        guest.syncOnIdle !== true || guest.mask !== reference.guest.mask ||
        !(guest.thread?.all.cpuMs > 0) || !(guest.wallMs > 0) ||
        (timed ? !(Number.isFinite(row.speedPercent) && row.speedPercent > 0) : row.speedPercent !== null))
      throw Error('Mismatched region replay configuration');
    checkPictures(row, true, reference);
    if (guest.fields !== 1440 || guest.newPresents !== guest.fields ||
        guest.periods.reduce((sum, p) => sum + p.newPresents, 0) !== guest.fields)
      throw Error('Incomplete region picture delivery');
    compareGuest(reference.guest, guest);
    const {cold, warm} = preparation;
    checkPreparation(cold, true);
    if (['total', 'compiled', 'deferred', 'refused'].some(k => cold[k] !== reference.preparation.cold[k]))
      throw Error('Different region plans');
    const stats = guest.regions;
    checkRegions(stats, mode);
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
