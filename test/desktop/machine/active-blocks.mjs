// SPDX-License-Identifier: GPL-2.0-or-later
// Compare a CPU profile of original code with a separate, instrumented
// replay. Expose only aggregate counts and whole-function CPU weights.
import {pathToFileURL} from 'node:url';
import {compareGuest} from '../../guest.mjs';
import {checkCompiler} from '../../rust-regions/gameplay.mjs';
import {summarizeActive} from '../../rust-regions/multi-counts.js';
import {load} from './compare.mjs';
import {recoverBlocks, screens} from './multi-entry.mjs';
import {browserWeights, multiEntryMemory} from './weights.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;

// The original profile predates explicit block lengths. Require the cut
// reconstructed from the entry list to agree with the fresh ANA1 packet,
// even for functions which did not appear in the CPU sample.
export function checkActive(bodies, totalMs, profile, receipt, visits) {
  if (receipt?.pass !== 'multi' || receipt.mode !== 'hits' ||
      !Array.isArray(profile?.bodies) || !profile.bodies.length ||
      profile.bodies.length !== receipt.bodies || !count(visits) || !visits)
    throw Error('Missing block evidence');
  const report = summarizeActive(bodies, totalMs, profile, recoverBlocks, screens);
  let blocks = 0, early = 0, reached = 0;
  for (const body of profile.bodies) {
    const {lengths, entries, hits} = body;
    const result = recoverBlocks({entry:entries[0], ...body});
    if (!multiEntryMemory(body) || !result || !Array.isArray(lengths) ||
        lengths.length !== entries.length || !count(body.early) ||
        !count(early + body.early) || result.blocks.some((b,i) => b.length !== lengths[i]))
      throw Error('Inconsistent analyzer blocks');
    blocks += entries.length;
    early += body.early;
    reached += hits.filter(n => n > 0).length;
  }
  if (blocks !== receipt.blocks || report.all.visits !== visits)
    throw Error('Unaccounted block visits');
  return {blocks, reached, early, ...report};
}

export function matchPlan(source, probe) {
  const a = source.result.preparation.prepared, b = probe.result.preparation.prepared;
  compareGuest(source.result.guest, probe.result.guest);
  checkCompiler(a.regionCompiler);
  checkCompiler(b.regionCompiler);
  if (source.host !== 'browser' || probe.host !== 'multi' || source.scene !== probe.scene ||
      source.inputs !== probe.inputs || source.cpus !== probe.cpus ||
      source.result.browser !== probe.result.browser ||
      JSON.stringify(source.siblings) !== JSON.stringify(probe.siblings) ||
      !/^[0-9a-f]{64}$/.test(a.planDigest) ||
      ['planDigest','entries','total','compiled','modules','deferred'].some(k => a[k] !== b[k]) ||
      !(a.codeBytes < b.codeBytes)) throw Error('Different multi-entry plan or replay');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser, probes, scene] = process.argv.slice(2);
  if (!probes || process.argv.length > 5 || (scene !== undefined && !/^[A-E]$/.test(scene)))
    throw Error('Expected BROWSER_DIR COUNTER_DIR [SCENE]');
  const results = [];
  let identity;
  for (const key of scene ?? 'DABEC') {
    const control = load(browser, 'browser', key);
    const probe = load(probes, 'multi', key);
    const {row, profile, guest} = control;
    matchPlan(row, probe.row);
    browserWeights(profile, guest.thread);
    const current = JSON.stringify([row.build, probe.row.build, row.result.browser, row.cpus, row.siblings]);
    identity ??= current;
    if (current !== identity) throw Error('Mixed multi-entry builds or CPU sets');
    const {preparation, rustHits} = probe.row.result;
    results.push({scene:key, ...checkActive(profile.bodies, guest.thread.all.cpuMs,
      probe.profile, preparation.prepared.rust, rustHits)});
  }
  for (const result of results) console.log(JSON.stringify(result));
}
