// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spanClassifier,spanCosts} from '../../test/desktop/machine/word-spans.mjs';

const classify = spanClassifier();
const load = 0x8067fffc, store = 0x90670000, add = 0x38630001;
const branch = 0x4e800020, change = 0x38e70004;
const interleaved = [load,add,store,add,load,store];
const adjacent = [store,load,store,load];

test('classifies disjoint ranges and restarts after a base write or unsupported op',() => {
  assert.deepEqual(classify([load,branch,...interleaved,add,change,...adjacent,branch]),[
    {start:2,length:6,accesses:4,loads:2,adjacent:2,bytes:8},
    {start:10,length:4,accesses:4,loads:2,adjacent:4,bytes:8}
  ]);
  assert.deepEqual(classify([load,change,store,add]),[]);
  assert.deepEqual(classify([load,store,0x80680000,0x90680004]),[
    {start:0,length:2,accesses:2,loads:1,adjacent:2,bytes:8},
    {start:2,length:2,accesses:2,loads:1,adjacent:2,bytes:8}
  ]);
});

test('checks all input words and the complete block length before crossing into Rust',() => {
  for (const bad of [null,[],[1,-1],[3.5],[NaN],[0x100000000],Array(2),Array(265).fill(load)])
    assert.throws(() => classify(bad));
  assert.deepEqual(classify(Array(264).fill(load)),[
    {start:0,length:264,accesses:264,loads:264,adjacent:264,bytes:4}
  ]);
});

test('owner CPU, block hits, span opportunities and missing probes have distinct denominators',() => {
  const row = {matched:true,id:1,percent:2.5,words:[...adjacent,change,...interleaved],visits:7};
  const costs = spanCosts([row,{...row,words:[load,store],visits:4},
    {...row,matched:false,id:2},{...row,visits:0,id:3}],classify);
  assert.equal(costs.unmatched,1);
  assert.equal(costs.cold,1);
  assert.equal(costs.reached,2);
  assert.deepEqual(costs.four,{owners:1,percent:2.5,blocks:1,visits:7,spans:14,loads:28,stores:28,
    possibleChecks:42,largest:42});
  assert.equal(costs.two.possibleChecks,46);
  assert.equal(costs.two.percent,2.5);
  assert.deepEqual(costs.newFour,costs.interleaved);
  assert.equal(costs.newFour.possibleChecks,21);
  assert.equal(costs.entry.spans,7);
  assert.equal(costs.uninterrupted.spans,7);
  assert.equal(costs.entryLoads.spans,0);
  assert.throws(() => spanCosts([{...row,visits:Number.MAX_SAFE_INTEGER}],classify));
  assert.throws(() => spanCosts([row,{...row,percent:1}],classify));
});

test('load-only entry screen excludes longer spans, intervening arithmetic and later groups',() => {
  const rows = [[load,load],[load,load,load],[load,load,load,load],Array(5).fill(load),
    [load,add,load],[add,load,load,load],[load,store,load]].map((words,id) =>
    ({id,words,matched:true,visits:1,percent:1,routed:0}));
  const costs = spanCosts(rows,classify);
  assert.equal(costs.entryLoads.spans,3);
  assert.equal(costs.entryLoads.possibleChecks,6);
  assert.equal(costs.entryTriple.spans,1);
  assert.equal(costs.entryTriple.possibleChecks,2);
  assert.deepEqual(costs.leadingTriples,[{visits:1,routed:0,percent:1,operations:3}]);
});
