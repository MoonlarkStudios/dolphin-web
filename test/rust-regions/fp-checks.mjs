// SPDX-License-Identifier: GPL-2.0-or-later
import {isDeepStrictEqual} from 'node:util';

const count = n => Number.isSafeInteger(n) && n >= 0;

// Validate the paired-site roster independently of game data and CPU
// samples. Return aggregate counts only, keeping all owner names private.
export function validateFpProbe(stats, probe, total) {
  if (!Array.isArray(probe?.owners) || probe.owners.length !== stats.changed)
    throw Error('Incomplete FP probe');
  let entries = 0, calls = 0, entered = 0, called = 0, sites = 0, bytes = 0;
  const seen = new Set();
  for (const row of probe.owners) {
    if (!/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(row.name) || seen.has(row.name) ||
        ![row.bytes,row.sites,row.entries,row.calls].every(count) ||
        row.bytes < 4096 || row.sites < 8 || row.sites%2) throw Error('Invalid FP probe');
    seen.add(row.name);
    entries += row.entries;
    calls += row.calls;
    entered += Number(row.entries>0);
    called += Number(row.calls>0);
    bytes += row.bytes;
    sites += row.sites;
  }
  if (!count(entries) || !entries || !count(calls) || probe.entries !== entries || probe.calls !== calls ||
      probe.entered !== entered || probe.called !== called || entries !== total ||
      sites !== stats.sites || bytes !== stats.original)
    throw Error('Inconsistent FP probe');
  return {entries,calls,entered,called,sites,bytes,changed:stats.changed,modules:stats.modules};
}

export function checkFpArm(p, prior, mode) {
  const f = p.outline;
  if (f?.mode !== mode || f.pass !== 'fpOutline' || f.groups !== p.modules ||
      f.fragments !== p.blockInputs.fragments || f.changed > f.fragments || f.original > p.blockInputs.bytes ||
      ![f.modules,f.changed,f.sites,f.pairs,f.original,f.reduced].every(n => count(n) && n>0) ||
      f.pairs*2 !== f.sites || f.pairs < 4*f.changed || f.modules > f.changed || f.modules > p.modules ||
      f.original-f.reduced !== 8*f.sites || !/^[0-9a-f]{64}$/.test(f.digest))
    throw Error('Invalid FP selection');
  if (prior && (!isDeepStrictEqual({...prior.outline,mode},f) ||
      prior.codeBytes - p.codeBytes < 13*(f.sites+f.changed)))
    throw Error('Different marked FP selection');
}
