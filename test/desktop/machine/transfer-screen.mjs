// SPDX-License-Identifier: GPL-2.0-or-later
// Rank whole functions for a future transfer probe. A block-start counter
// cannot identify the taken edge, the selected target or the path cost.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkActive, matchPlan} from './active-blocks.mjs';
import {load} from './compare.mjs';
import {retained} from './fallback-census.mjs';
import {recoverBlocks} from './multi-entry.mjs';
import {browserWeights} from './weights.mjs';

const bin = () => ({owners:0,percent:0});
const families = ['ctrCall','ctrJump','linkReturn','directCall',
  'localCall','exitCall','otherCall'];

function classify(word) {
  if (word === 0x4e800421) return 'ctrCall';
  if (word === 0x4e800420) return 'ctrJump';
  if (word === 0x4e800020) return 'linkReturn';
  if (word >>> 26 === 18 && (word & 1)) return 'directCall';
  return null;
}

// The last instruction is an unconditional linked branch. Count only
// a single Wasm call to an internal body or the exact exit stub. Check
// module membership independently with PPC's signed LI and absolute bit.
export function route(word, pc, block, contains) {
  if (block.guestCall !== 1 || !contains) return 'otherCall';
  const displacement = (word & 0x03fffffc) << 6 >> 6;
  const target = (((word & 2) ? 0 : pc) + displacement) >>> 0;
  if (block.exitCall && !block.localCall && !contains(target)) return 'exitCall';
  if (block.localCall && !block.exitCall && contains(target)) return 'localCall';
  return 'otherCall';
}

function credit(group, percent) {
  ++group.owners;
  group.percent += percent;
}

// The inputs have already passed checkActive. Include only observed
// multi-entry memory owners with code retained in the original capture.
export function rankTransfers(rows, counters, ranks, total) {
  const covered = bin(), marked = bin();
  const groups = Object.fromEntries(families.map(k => [k, {
    ...bin(), large:bin(), single:bin(), alsoStartedContinuation:bin(), sites:0, starts:0, top:[]
  }]));
  const seen = new Set();
  for (const {body, sites, entries, contains} of rows) {
    const rank = ranks.get(body.name);
    if (!Number.isInteger(rank) || rank < 1 || seen.has(rank)) throw Error('Invalid transfer owner');
    seen.add(rank);
    const percent = 100 * body.ms / total;
    credit(covered,percent);
    const probe = counters.get(body.name);
    if (!probe) continue;
    const {blocks} = recoverBlocks(body);
    if (blocks.length !== sites.blocks.length || probe.hits.length !== blocks.length)
      throw Error('Inconsistent transfer coverage');
    credit(marked,percent);
    const byKind = new Map();
    for (const [i,words] of blocks.entries()) {
      if (!probe.hits[i]) continue;
      const kind = classify(words.at(-1));
      if (!kind) continue;
      const end = body.entries[i] + 4*words.length;
      const next = body.entries.indexOf(end);
      const kinds = [kind];
      if (kind === 'directCall') kinds.push(route(words.at(-1),end-4,sites.blocks[i],contains));
      for (const family of kinds) {
        const found = byKind.get(family) ?? {sites:0,starts:0,continuation:false};
        ++found.sites;
        found.starts += probe.hits[i];
        if ((kind === 'ctrCall' || kind === 'directCall') && next >= 0 && probe.hits[next])
          found.continuation = true;
        byKind.set(family,found);
      }
    }
    for (const [kind,found] of byKind) {
      const group = groups[kind];
      const large = !!sites.counts.inner && entries >= 1024;
      credit(group,percent);
      if (large) credit(group.large,percent);
      if (found.sites === 1) credit(group.single,percent);
      if (found.continuation) credit(group.alsoStartedContinuation,percent);
      group.sites += found.sites;
      group.starts += found.starts;
      group.top.push({rank,percent,large,blocks:blocks.length,...found});
    }
  }
  for (const group of Object.values(groups))
    group.top = group.top.sort((a,b) => b.percent-a.percent || a.rank-b.rank).slice(0,5);
  if (!(total > 0) || !Number.isFinite(covered.percent) || covered.percent > 100.001)
    throw Error('Invalid transfer CPU total');
  return {covered,marked,groups};
}

export function screen(control, probe) {
  const {guest, profile, folder} = control;
  matchPlan(control.row, probe.row);
  browserWeights(profile,guest.thread);
  const total = guest.thread.all.cpuMs;
  const {preparation,rustHits} = probe.row.result;
  checkActive(profile.bodies,total,probe.profile,preparation.prepared.rust,rustHits);
  const counters = new Map(probe.profile.bodies.map(b => [b.name,b]));
  const ranks = new Map(profile.bodies.map((b,i) => [b.name,i+1]));
  const source = retained(profile.bodies,digest => readFileSync(join(folder,digest+'.wasm')),true);
  return rankTransfers(source,counters,ranks,total);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser, counters] = process.argv.slice(2);
  if (process.argv.length !== 4) throw Error('Expected BROWSER_DIR COUNTER_DIR');
  const results = [];
  let identity;
  for (const scene of 'DABEC') {
    const control = load(browser,'browser',scene), probe = load(counters,'multi',scene);
    const {row} = control;
    const key = JSON.stringify([row.build,probe.row.build,row.result.browser,row.cpus,row.siblings]);
    identity ??= key;
    if (identity !== key) throw Error('Different transfer builds or CPU sets');
    results.push({scene,...screen(control,probe)});
  }
  console.log(JSON.stringify(results));
}
