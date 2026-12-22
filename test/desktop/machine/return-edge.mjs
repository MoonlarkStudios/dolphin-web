// SPDX-License-Identifier: GPL-2.0-or-later
// Match the pre-dispatch PC of a linked branch to a second sampled owner.
// Count incoming and outgoing targets independently. A pair of matching
// totals cannot establish that any one call completed a round trip.
import {pathToFileURL} from 'node:url';
import {wordTarget} from '../../rust-regions/multi-probe.js';
import {load, paired} from './compare.mjs';
import {exactRegions} from './exact-regions.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;

export function returnEdge(pair, probe, from, to) {
  const records = exactRegions(pair, probe);
  function owner(rank, kind) {
    const record = records.find(r => r.row.rank === rank && r.exclusive && r.kind === kind);
    const body = record?.row.body;
    if (!body || body.entries.length !== 2 || !/^[0-9a-f]{64}$/.test(body.digest))
      throw Error('Missing exact branch owner');
    return body;
  }
  const caller = owner(from, 'separate'), target = owner(to, 'joined');
  const {bodies} = probe.profile;
  const targets = bodies.filter(b => wordTarget({...b, ops:b.ops.flat()}));
  if (targets.length !== 1 || targets[0].name !== target.name ||
      bodies.some(b => b.name !== target.name && b.entries.includes(target.entry)))
    throw Error('Ambiguous branch destination');
  const source = bodies.find(b => b.name === caller.name);
  const {branch, lengths, entries, ops, hits} = source;
  if (!branch || branch.watched !== target.entry || entries[1] !== entries[0]+4*lengths[0] ||
      ops[lengths[0]-1][1] !== 0x4e800421 || ops.at(-1)[1] !== 0x4e800020)
    throw Error('Unverified linked branch');
  const {other, matched} = branch;
  const dispatched = other + matched;
  if (![other, matched, dispatched].every(count) || !dispatched || dispatched > hits[0])
    throw Error('Invalid branch counters');
  let returns;
  if (source.returned !== undefined) {
    const {flat,nested} = source.returned;
    const {misses} = targets[0];
    const collides = b => b.branch && (b.entries[1] & 0x3ffc) === (entries[1] & 0x3ffc);
    if (![flat,nested,flat+nested,misses,hits[1]].every(count) || flat + nested > misses ||
        bodies.some(b => b !== source && (b.entries.includes(entries[1]) || collides(b))))
      throw Error('Unverified continuation');
    returns = {flat,nested,misses,continuationStarts:hits[1]};
  }
  return {scene:pair.scene, from, to, differentModules:caller.digest !== target.digest,
    ...(returns && {returns}),
    callerStarts:hits[0], dispatched, matched, other, percent:100*matched/dispatched,
    targetStarts:targets[0].hits[0]};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, counters, scene, from, to] = process.argv.slice(2);
  if (process.argv.length !== 8 || !/^[A-E]$/.test(scene) || ![from,to].every(n => /^[1-9]\d*$/.test(n)))
    throw Error('Expected NATIVE_DIR BROWSER_DIR COUNTER_DIR SCENE CALLER_RANK TARGET_RANK');
  const pair = paired(native, browser, scene);
  console.log(JSON.stringify(returnEdge(pair, load(counters, 'multi', scene), Number(from), Number(to))));
}
