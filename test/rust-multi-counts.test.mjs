// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {recoverBlocks} from './desktop/machine/multi-entry.mjs';
import {summarizeActive} from './rust-regions/multi-counts.js';

const load = 0x80640000, store = 0x90640004, add = 0x38630001;
const screens = {loads:b => b.includes(load), stores:b => b.includes(store)};
function owner(n, ms, words = [load, add, store]) {
  const entry = 64*n;
  const name = 'r00000040_f' + entry.toString(16).padStart(8,'0');
  const entries = words.map((_, i) => entry + 4*i);
  return {name, entry, entries, ops:words.map((w, i) => [entries[i], w]), ms};
}
function probe({name, entries, ops}, hits, activations = 1, misses = 0) {
  return {name, entries, ops, hits, activations, misses};
}
const report = bodies => ({version:1, bodies});
const screen = (bodies, evidence, total = 100) =>
  summarizeActive(bodies, total, evidence, recoverBlocks, screens);

test('whole-owner percentages partition each family independently of visit frequency', () => {
  const a = owner(1, 4), b = owner(2, 8), c = owner(3, 12), d = owner(4, 16);
  const unsampled = owner(5, 0, [add, add]);
  const result = screen([a,b,c,d], report([
    probe(c, [111,0,0]), probe(a, [0,10,1], 4, 2), probe(b, [1,0,1]),
    probe(unsampled, [0,5], 3, 1)
  ]));
  assert.deepEqual(result.all, {owners:4, activations:9, misses:3, visits:129});
  assert.deepEqual(result.unsampled, {owners:1, activations:3, misses:1, visits:5});
  assert.deepEqual(result.unmarked, {owners:1, percent:16});
  const {loads, stores} = result.families;
  assert.deepEqual(loads, {
    eligible:{owners:4, percent:40}, none:{owners:1, percent:4},
    mixed:{owners:1, percent:8}, only:{owners:1, percent:12},
    unmarked:{owners:1, percent:16}, matchingVisits:112, otherVisits:12
  });
  assert.deepEqual(stores.mixed, {owners:2, percent:12});
  assert.deepEqual(stores.none, {owners:1, percent:12});
  assert.equal(stores.matchingVisits, 2);
  assert.equal(stores.otherVisits, 122);
  for (const family of [loads, stores])
    assert.equal(family.matchingVisits + family.otherVisits, result.all.visits - result.unsampled.visits);
  for (const key of [a.name, String(a.entry), String(load), 'hits', 'entries', 'ops'])
    assert.ok(!JSON.stringify(result).includes(key));
});

test('zero visits differ from missing probes and activation counts do not imply block hits', () => {
  const a = owner(1, 10), b = owner(2, 20), c = owner(3, 3, [add, add]);
  const {families, unmarked} = screen([a,b,c], report([probe(a, [0,0,0], 7, 7)]), 40);
  assert.deepEqual(families.loads.none, {owners:1, percent:25});
  assert.deepEqual(families.loads.unmarked, {owners:1, percent:50});
  assert.deepEqual(unmarked, {owners:1, percent:50});
  assert.equal(families.loads.matchingVisits + families.loads.otherVisits, 0);
});

test('shared suffixes retain both occurrences, but the owner contributes its CPU once', () => {
  const a = owner(1, 5, [load, load]);
  a.ops.splice(1, 0, a.ops[1]);
  const p = probe(a, [4,3]);
  const {loads} = screen([a], report([p])).families;
  assert.deepEqual(loads.only, {owners:1, percent:5});
  assert.equal(loads.matchingVisits, 7);
  assert.throws(() => screen([a], report([{...p, ops:a.ops.slice(0,2)}])));
});

test('rejects changed identities, membership and analyzer data including unsampled corruption', () => {
  const a = owner(1, 5), p = probe(a, [2,1,3]);
  const b = owner(2, 10), q = probe(b, [3,1,1]);
  for (const change of [
    {name:'bad'}, {name:b.name}, {entries:p.entries.slice().reverse()},
    {entries:[a.entry, a.entry+8], hits:[2,2]},
    {ops:p.ops.slice().reverse()}, {ops:[...p.ops.slice(0,2), [p.entries[2], add]]},
    {ops:[[a.entry+4, load], ...p.ops.slice(1)]}
  ]) assert.throws(() => screen([a], report([{...p, ...change}])));
  assert.throws(() => screen([a], report([p, {...q, ops:null}])));
  assert.throws(() => screen([{...a, ops:null}], report([p])));
  assert.throws(() => screen([a,a], report([p])));
  assert.throws(() => screen([a], report([q,q])));
});

test('counter validation covers every site and overflow across sites and owners', () => {
  const a = owner(1, 5), b = owner(2, 10);
  const p = probe(a, [1,1,1]), q = probe(b, [1,1,1]);
  const max = Number.MAX_SAFE_INTEGER;
  for (const change of [
    {activations:-1}, {misses:0.1}, {hits:[1,2]}, {hits:[1,2,3,4]},
    {hits:[1,-1,0]}, {hits:[1,,0]}, {hits:[max+1,0,0]}, {hits:[max,1,0]},
    {hits:[max,0,0]}, {activations:max}, {misses:max}
  ]) assert.throws(() => screen([a], report([{...p, ...change}, {...q, misses:1}])));
  assert.throws(() => screen([a], {version:2, bodies:[p]}));
  assert.throws(() => screen([a], report([p]), 0));
  assert.throws(() => screen([a], report([p]), 4));
  assert.throws(() => screen([{...a, ms:NaN}], report([p])));
});
