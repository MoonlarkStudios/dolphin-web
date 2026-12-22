// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkLowering, trials} from './rust-regions/gameplay.mjs';
import {score} from './rust-regions/score.mjs';
import {checkWordHits, wordDifference} from './rust-regions/word-counts.mjs';
import {matchWordRegion} from './desktop/machine/word-code.mjs';

test('targeted return experiment preserves both E orders and cannot produce a suite score', () => {
  const runs = trials('8-11', 'wordReturn');
  assert.deepEqual(runs, trials('8-11', 'blocks').filter(t => t.scene === 'E'));
  assert.deepEqual(runs.map(t => t.kind), ['hits','rust','cpp','native','native','cpp','rust']);
  assert.throws(() => score(runs.filter(t => t.kind === 'rust')), /timing orders/);
  assert.throws(() => trials('8-10', 'wordReturn'));
});

test('return bodies retain all original bytes in the private function', () => {
  const stats = {pass:'wordReturn', mode:'hits', publicBytes:320, privateBytes:609, replacedBytes:609,
    changed:1, blocks:2, fragments:5, refused:4, inputBytes:4000, outputBytes:4320, digest:'a'.repeat(64)};
  checkLowering('hits', stats, 'wordReturn');
  checkLowering('rust', {...stats, mode:'timing'}, 'wordReturn');
  for (const bad of [{privateBytes:608}, {publicBytes:0}, {replacedBytes:608}, {changed:0},
    {digest:undefined}, {blocks:1}, {outputBytes:4319}, {large:0}, {pass:'pairedSplit'},
    {publicBytes:1025, outputBytes:5025}, {privateBytes:4100, replacedBytes:4100}])
    assert.throws(() => checkLowering('hits', {...stats, ...bad}, 'wordReturn'));
});

test('both direct blocks must execute and refusals never earn direct visits', () => {
  const rustWord = wordDifference([10,10,1],[16,15,3]);
  assert.deepEqual(rustWord, {first:6, second:5, fallback:2});
  checkWordHits({rustWord, rustHits:11});
  assert.throws(() => checkWordHits({rustWord, rustHits:13}));
  for (const change of [{first:0}, {second:0}, {fallback:-1}, {extra:0}])
    assert.throws(() => checkWordHits({rustWord:{...rustWord, ...change}, rustHits:11}));
  for (const bad of [[9,10,1], [10,11,0], [10,10], [12,10,1.5], [Number.MAX_SAFE_INTEGER,101,1]])
    assert.throws(() => wordDifference([10,10,1],bad));
});

test('the retained word replacement must identify the exact joined control', () => {
  const body = {digest:'a'.repeat(64), name:'original', entries:[4,20],
    ops:[1,2,3,4,5,6].map((w,i) => [4 + 4*i,w]), wasmBytes:600};
  const original = {body};
  const replacement = {body:{...structuredClone(body), direct:true, privateBytes:600, wasmBytes:400}};
  const records = [{row:original, matches:[{}], exclusive:true, kind:'joined'}];
  const prepared = {planDigest:'d'.repeat(64), entries:2, modules:1, compiled:1, total:1, deferred:0};
  const pair = (host, row, bytes, rust) => ({scene:'E', browser:'v', builds:['native',host], rows:[row],
    source:{host, inputs:'same', cpus:'8-11', siblings:[[8],[9],[10],[11]],
      result:{guest:{periods:[{ticks:17}]}, preparation:{prepared:{...prepared,codeBytes:bytes,rust}}}}});
  const a = pair('browser', original, 800);
  const b = pair('words', replacement, 1200, {changed:1, privateBytes:600, publicBytes:400});
  assert.equal(matchWordRegion(a,b,records).changed, replacement);
  for (const change of [{kind:'separate'}, {exclusive:false}])
    assert.throws(() => matchWordRegion(a,b,[{...records[0],...change}]));
  for (const change of [{name:'other'}, {ops:body.ops.toReversed()}, {entries:[4]}, {direct:false},
    {digest:undefined}, {privateBytes:599}, {wasmBytes:401}]) {
    const invalid = structuredClone(b);
    Object.assign(invalid.rows[0].body, change);
    assert.throws(() => matchWordRegion(a,invalid,records));
  }
});
