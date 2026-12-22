// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {laneCosts,laneSites} from './desktop/machine/lane-screen.mjs';

const locals = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127];
const dispatch = [2,64,3,64,2,64,2,64,11];
const store = (offset,source) => [32,0,32,source,57,3,(offset%128)+128,Math.floor(offset/128)];
const pair = (offset,source) => [...store(offset,source),...store(offset+8,source)];
const empty = {scratch:0,scalar:0};

function scan(body,prefix = [],frame = locals,hints = new Map()) {
  const code = Uint8Array.from([...frame,...prefix,...dispatch,...body,11,11,11,11]);
  return laneSites({code,hints},[]);
}

test('lane screen includes each nested pair once across both sources and FPR endpoints',() => {
  const body = [65,1,4,64,...pair(160,6),5,...pair(656,55),11,...pair(256,40)];
  const counts = {scratch:1,scalar:2};
  assert.deepEqual(scan(body),counts);
  assert.deepEqual(scan(body,[],locals.with(17,3)),counts);
  assert.deepEqual(scan([...pair(160,6),...pair(160,6)]),{scratch:2,scalar:0});
});

test('reject different lane sources, destinations, encodings, alignments and intervening ops',() => {
  const first = store(160,6), next = store(168,6);
  for (const body of [
    [...first,...store(168,40)], [...first,...store(184,6)], [...first,...first], [...next,...first],
    [...first,1,...next], [...first,...next.with(1,1)], [...first.with(5,2),...next],
    [...first,...next.with(5,2)], [...first,...next.with(4,55)],
    [...first,...next.slice(0,-1),129,0], pair(144,6), pair(672,6), pair(168,6),
    pair(160,5), pair(160,7), pair(160,39), pair(160,56)
  ]) assert.deepEqual(scan(body),empty);
});

test('never count immediate data or stores in the dispatch preamble',() => {
  const data = pair(160,6);
  assert.deepEqual(scan([0xfd,12,...data,26],data),empty);
  assert.deepEqual(scan([0xfd,12,...data,26,...pair(160,42)]),{scratch:0,scalar:1});
  // A hint inside either store is not attached to a decoded branch.
  assert.throws(() => scan(data,[],locals,new Map([[locals.length+dispatch.length+4,false]])));
});

test('a pointer mutation anywhere excludes the complete owner and malformed frames fail closed',() => {
  const stores = pair(160,6);
  assert.deepEqual(scan(stores,[32,0,33,0]),empty);
  assert.deepEqual(scan([...stores,32,0,34,0,26]),empty);
  assert.deepEqual(scan([...stores,32,1,33,1]),{scratch:1,scalar:0});
  assert.throws(() => scan(stores,[],locals.with(6,127)));
  assert.throws(() => scan(stores,[],locals.with(17,4)));
});

test('CPU concentration counts overlapping owners once and retains the full thread denominator',() => {
  const rows = Array.from({length:11},(_,id) => ({id,ms:id+1,scratch:1,scalar:id === 0 ? 2 : 0}));
  rows.push({id:11,ms:20,...empty});
  const report = laneCosts(rows,100);
  assert.deepEqual(report.retained,{owners:12,sites:13,percent:86});
  assert.deepEqual(report.either,{owners:11,sites:13,percent:66});
  assert.deepEqual(report.scratch,{owners:11,sites:11,percent:66});
  assert.deepEqual(report.scalar,{owners:1,sites:2,percent:1});
  assert.deepEqual(report.repeated,{owners:1,sites:3,percent:1});
  assert.deepEqual(report.topTen,{owners:10,sites:10,percent:65});
});

test('ambiguous owners, invalid counts and inconsistent CPU fail closed',() => {
  const row = {id:1,ms:9,scratch:1,scalar:0};
  for (const change of [{id:NaN},{ms:-1},{ms:Infinity},{scratch:0.5},{scalar:-1},
    {scalar:Number.MAX_SAFE_INTEGER}]) assert.throws(() => laneCosts([{...row,...change}],10));
  assert.throws(() => laneCosts([row,row],100));
  for (const total of [0,8,NaN,Infinity]) assert.throws(() => laneCosts([row],total));
});
