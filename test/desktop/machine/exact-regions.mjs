// SPDX-License-Identifier: GPL-2.0-or-later
// Private comparison of whole sampled functions. Block counters establish
// reachability in a separate replay. They never allocate CPU to a path.
import {pathToFileURL} from 'node:url';
import {checkActive, matchPlan} from './active-blocks.mjs';
import {load, paired} from './compare.mjs';
import {recoverBlocks} from './multi-entry.mjs';
import {multiEntryMemory, nativeCost, orderedMatch} from './weights.mjs';

// Require an exact native start, full length and every PC and word in
// order. The joined case also requires contiguous PCs across all cuts.
function exactSequence(entry, ops, native) {
  return orderedMatch({entry, entries:[entry], ops}, native);
}

function match(row, blocks) {
  const {body, touching} = row;
  const candidates = [...touching];
  if (candidates.length === 1 && exactSequence(body.entry, body.ops, candidates[0]))
    return {kind:'joined', matches:candidates, exclusive:true};

  const matches = [];
  let at = 0;
  for (const [i, block] of blocks.entries()) {
    const ops = body.ops.slice(at, at + block.length);
    const exact = candidates.filter(n => exactSequence(body.entries[i], ops, n));
    if (exact.length !== 1) return null;
    matches.push(exact[0]);
    at += block.length;
  }
  if (new Set(matches).size !== blocks.length) return null;
  return {kind:'separate', matches, exclusive:matches.length === touching.size};
}

function study(pair, probe) {
  matchPlan(pair.source, probe.row);
  const {preparation, rustHits} = probe.row.result;
  const cpuMs = pair.source.result.guest.thread.all.cpuMs;
  checkActive(pair.rows.map(r => r.body), cpuMs, probe.profile, preparation.prepared.rust, rustHits);
  const counters = new Map(probe.profile.bodies.map(b => [b.name, b.hits]));
  const records = [], reached = [], inactive = [], unmarked = [];
  for (const row of pair.rows) {
    if (!multiEntryMemory(row.body)) continue;
    const parts = recoverBlocks(row.body);
    if (!parts) continue;
    const hits = counters.get(row.body.name);
    const active = hits?.every(n => n > 0);
    if (active) reached.push(row);
    const result = match(row, parts.blocks);
    if (!result) continue;
    if (!active) {
      // Only report these structural matches as a separate aggregate.
      (hits ? inactive : unmarked).push(row);
      continue;
    }
    const native = nativeCost(result.matches, pair.perTick);
    if (!Number.isFinite(native) || native <= 0) throw Error('Invalid exact native cost');
    records.push({row, ...result, hits:hits.slice(), native, difference:row.browser - native});
  }
  records.sort((a,b) => b.row.browser - a.row.browser || a.row.rank - b.row.rank);
  return {records, reached, inactive, unmarked};
}

// Local analysis only. matches follows browser entry order for separate
// blocks, or contains one JIT64 block for joined code. hits always follows
// the original browser entries. Timings use CPU ms per guest second.
export function exactRegions(pair, probe) {
  return study(pair, probe).records;
}

export function summarizeExact(pair, probe) {
  const {records, reached, inactive, unmarked} = study(pair, probe);
  function coverage(rows) {
    const browser = rows.reduce((n, row) => n + row.browser, 0);
    return {owners:rows.length, browser, percent:100 * browser / pair.total};
  }
  function describe({row, kind, matches, native, difference}) {
    return {kind, rank:row.rank, entries:row.body.entries.length, instructions:row.body.ops.length,
      wasmBytes:row.body.wasmBytes, nativeBlocks:matches.length, touching:row.touching.size,
      percent:100 * row.browser / pair.total, browser:row.browser, native, difference};
  }
  function group(filter) {
    const subset = records.filter(filter);
    // Several owners may refer to the same native code. Union blocks
    // before summing the group, even when ranking individual owners.
    const native = new Set(subset.flatMap(r => r.matches));
    return {...coverage(subset.map(r => r.row)), native:nativeCost(native, pair.perTick)};
  }
  const exclusive = records.filter(r => r.exclusive);
  const ranked = [...exclusive].sort((a,b) => b.difference - a.difference || a.row.rank - b.row.rank);
  return {scene:pair.scene, allEntriesReached:coverage(reached),
    exactWithUnreached:coverage(inactive), exactWithoutProbe:coverage(unmarked),
    joined:group(r => r.kind === 'joined'),
    separate:group(r => r.kind === 'separate' && r.exclusive),
    separateWithOtherTouches:group(r => !r.exclusive),
    byBrowser:exclusive.slice(0,5).map(describe), byDifference:ranked.slice(0,5).map(describe)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, counters, scene] = process.argv.slice(2);
  if (!counters || process.argv.length > 6 || (scene !== undefined && !/^[A-E]$/.test(scene)))
    throw Error('Expected NATIVE_DIR BROWSER_DIR COUNTER_DIR [SCENE]');
  const results = [];
  let identity;
  for (const key of scene ?? 'DABEC') {
    try {
      const pair = paired(native, browser, key);
      const probe = load(counters, 'multi', key);
      const current = JSON.stringify([...pair.builds, probe.row.build, pair.browser,
        pair.source.cpus, pair.source.siblings]);
      identity ??= current;
      if (current !== identity) throw Error('Mixed profile settings');
      results.push(summarizeExact(pair, probe));
    } catch {
      throw Error('Invalid or missing region profiles for scene ' + key);
    }
  }
  for (const result of results) console.log(JSON.stringify(result));
}
