// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {scalarClassifier,scalarCosts,scalarRounding,scalarSites,scalarStores} from '../../test/desktop/machine/scalar-spans.mjs';

const classify = scalarClassifier();
const load = 0xc0010000, other = 0xc03ffffc, store = 0xd0010000;
const mul = 0xec000032, fused = 0xec01003a, branch = 0x4e800020;
const program = [load,fused,other,fused,store];

test('the Rust bridge preserves aliases, provenance, stores and rounding flag writes',() => {
  assert.deepEqual(classify(program),[{
    start:0,length:5,math:2,loads:2,stores:1,bases:2,inputs:1,outputs:2,forwarded:4,
    products:2,localFactors:2,loadedFactors:1,localPairs:1,fused:2,localFused:1,flagWrites:2,loadAfterStore:false,overwritten:2,
    overwrittenMath:1,readOnlyLength:0
  }]);
  const [a,b] = classify([load,mul,mul+1,mul,store,other,mul,branch,load]);
  assert.equal(a.inputs,0);
  assert.equal(a.math,1);
  assert.equal(b.start,3);
  assert.equal(b.inputs,1);
  assert.equal(b.loadAfterStore,true);
  assert.equal(b.localFactors,1);
  assert.deepEqual(classify([load,store,branch,mul+1]),[]);
});

test('reject malformed guest words, empty and oversized blocks before invoking Rust',() => {
  for (const bad of [null,[],[1,-1],[0x100000000],[1.5],[NaN],Array(2),Array(265).fill(mul)])
    assert.throws(() => classify(bad));
  const [span] = classify(Array(264).fill(mul));
  assert.equal(span.math,264);
  assert.equal(span.localFactors,263);
  assert.equal(span.localPairs,263);
  assert.equal(span.loadedFactors,0);
  assert.equal(span.overwritten,263);
  assert.equal(span.overwrittenMath,263);
});

const row = {id:1,ordinal:0,matched:true,percent:1.5,visits:100000,words:[...program,branch,mul,mul]};
const label = {id:1,ordinal:0}, second = {id:1,ordinal:1}, outside = {id:9,ordinal:1};

test('a terminal store stays outside an interior window, including its unrelated inputs',() => {
  const localFused = 0xec00003a, externalStore = 0xd03f0000;
  const body = [load,mul,localFused,externalStore];
  const [span] = classify(body);
  assert.equal(span.readOnlyLength,3);
  assert.equal(span.inputs,1);
  assert.equal(classify([load,mul,store,mul])[0].readOnlyLength,0);
  const rows = [{...row,words:[branch,...body,branch,load,mul,mul],visits:10},
    {...row,...second,words:[...body],visits:7}];
  const published = (_,s) => ({covered:s.math,references:s.math,splitHints:0,hinted:0,
    unreachable:0,published:s.math});
  const {windows:w} = scalarCosts(rows,classify,[],published);
  assert.deepEqual(w.evidence,{eligible:3,unavailable:0,incomplete:0});
  assert.deepEqual([w.all.owners,w.all.percent,w.all.blocks,w.all.starts,w.all.spans],[1,1.5,2,17,3]);
  assert.deepEqual([w.all.overwrittenMath,w.all.stores,w.all.math],[27,0,54]);
  assert.deepEqual([w.interior.spans,w.interior.starts,w.beforeStore.spans],[2,10,2]);
  assert.deepEqual([w.fused.fused,w.simple.fused,w.simple.math],[17,0,20]);
  const missing = scalarCosts(rows,classify,[]).windows;
  assert.equal(missing.all.blocks,0);
  assert.equal(missing.evidence.unavailable,3);
  const partial = (r,s) => ({...published(r,s),published:1});
  const incomplete = scalarCosts(rows,classify,[],partial).windows;
  assert.equal(incomplete.all.blocks,0);
  assert.equal(incomplete.evidence.incomplete,3);
  assert.throws(() => scalarCosts(rows,classify,[],() => ({published:3})));
});

test('count each reached block, owner and native path once with overlapping candidates',() => {
  const labels = [row,{...row,...second,words:[load,mul,mul],visits:7},
    {...row,id:2,visits:0,matched:false},{...row,id:3,visits:0}];
  const native = [{ticks:7,parts:[label,second,label,outside]},{ticks:2,parts:[second]},
    {ticks:8,parts:[outside]}];
  const s = scalarCosts(labels,classify,native);
  assert.deepEqual([s.cold,s.missing,s.reached],[1,1,2]);
  const g = s.guarded;
  assert.deepEqual([g.percent,g.owners,g.blocks,g.spans,g.starts,g.math],[1.5,1,2,3,100007,400014]);
  assert.deepEqual([g.nativeBlocks,g.nativeTicks,g.crossingTicks],[2,9,7]);
  assert.equal(s.entryLocal.math,14);
  assert.equal(s.entryReadOnly.math,14);
  assert.equal(s.entry.math,200014);
  assert.equal(s.frequent.length,3);
  assert.equal(s.hotOwners.length,1);
  assert.equal(s.hotOwners[0].nativeTicks,7);
  assert.equal(s.hotOwners[0].sites,null);
  assert.doesNotMatch(JSON.stringify(s),/"(id|ordinal|entryPc|words|pc|digest|parts|start)":/);
});

test('the screen excludes later loads, excessive bases and more than two live inputs',() => {
  const words = [[store,other,mul,mul],[load,load+65536,load+131072,load+196608,load+262144,mul,mul],
    [fused,fused+2*65536],[branch,mul,mul]];
  const s = scalarCosts(words.map((words,id) => ({...row,id,words})),classify,[]);
  assert.deepEqual([s.multiple.blocks,s.ordered.blocks,s.guarded.blocks,s.entry.blocks],[4,3,1,0]);
  assert.equal(s.hotOwners.length,1);
});

test('require both exact lane stores from the pinned scratch local at the arm boundary',() => {
  const then = [32,0,32,40,57,3,160,1,32,0,32,40,57,3,168,1];
  assert.ok(scalarStores(mul,{then}));
  assert.ok(!scalarStores(mul+2**21,{then}));
  assert.ok(!scalarStores(mul,{then,constantTrue:true}));
  assert.ok(!scalarStores(mul,{then:then.with(11,41)}));
  assert.ok(!scalarStores(mul,{then:then.slice(0,-1)}));
  assert.ok(!scalarStores(mul,{then:[1,...then]}));
});

test('factor rounding requires an exact instruction sequence inside the fast MSR arm',() => {
  const sequence = [0xbd,0x22,4,0x42,0x80,0x80,0x80,0x40,0x83,0x20,4,
    0x42,0x80,0x80,0x80,0xc0,0,0x83,0x7c,0xbf];
  const arm = bytes => ({constantTrue:true,then:Uint8Array.from(bytes)});
  const ordinary = [0x20,40,...sequence,0xa2];
  const madd = [0x20,44,...sequence,0x21,44];
  assert.ok(scalarRounding(mul,arm(ordinary)));
  assert.ok(scalarRounding(fused,arm(madd)));
  assert.ok(!scalarRounding(mul,arm(madd)));
  assert.ok(!scalarRounding(fused,arm(ordinary)));
  assert.ok(!scalarRounding(fused,arm([...madd,...madd])));
  assert.ok(!scalarRounding(fused,{...arm(madd),constantTrue:false}));
  // Start with five bytes hidden in the immediate of an f64.const.
  assert.ok(!scalarRounding(mul,arm([0x44,0,0,0,...ordinary])));
});

test('rounding exposure requires every product in the span and charges time once per owner',() => {
  const labels = [{...row,words:program},{...row,ordinal:1,words:[load,mul],visits:3}];
  const sites = (row,s) => ({covered:s.math,references:2*s.math,splitHints:s.math,hinted:s.math,
    unreachable:s.math,published:s.math,rounded:s.products});
  const {rounding:r} = scalarCosts(labels,classify,[],sites);
  assert.deepEqual(r.evidence,{eligible:2,unavailable:0,incomplete:0,verified:2,products:3});
  assert.deepEqual([r.all.percent,r.all.owners,r.all.blocks,r.all.localFactors],[1.5,1,2,200003]);
  assert.deepEqual([r.all.loadedFactors,r.paired.localPairs,r.fused.localFused],[100003,100003,100000]);
  const partial = (row,s) => row.ordinal ? null : {...sites(row,s),rounded:1};
  const {rounding:p} = scalarCosts(labels,classify,[],partial);
  assert.deepEqual(p.evidence,{eligible:2,unavailable:1,incomplete:1,verified:0,products:0});
  assert.equal(p.all.localFactors,0);
});

test('a retained reference needs the exact word and position within its own entry',() => {
  const [span] = classify(program);
  const calls = [{word:fused,pc:104,math:true,hinted:true,unreachable:true},{word:fused,pc:104,math:true,stores:true},
    {word:fused,pc:112,math:true,stores:true},{word:fused,pc:120,math:true}];
  const sites = scalarSites(calls,100,program,span);
  assert.deepEqual(sites,{covered:2,references:3,splitHints:1,hinted:1,unreachable:1,published:2,rounded:0});
  assert.equal(scalarSites(calls,200,program,span).covered,0);
  assert.equal(scalarSites(calls.slice(1),100,program,span).splitHints,0);
  const costs = scalarCosts([{...row,words:program}],classify,[],() => sites);
  const {rounded,...totals} = sites;
  assert.equal(rounded,0);
  assert.deepEqual(costs.retained,{spans:1,math:2,...totals,overwrittenMath:1,weightedOverwrittenMath:row.visits});
  assert.deepEqual(costs.hotOwners[0].sites,sites);
  assert.throws(() => scalarSites([{...calls[0],word:mul}],100,program,span));
  assert.throws(() => scalarSites(calls,100,program,{...span,math:3}));
});

test('mixed owner weights, repeated labels, inconsistent probes and invalid totals fail closed',() => {
  for (const bad of [{},{ordinal:1,percent:0.5},{id:4,matched:false},{id:5,visits:-1},
    {id:6,visits:Number.MAX_SAFE_INTEGER},{id:7,percent:100}])
    assert.throws(() => scalarCosts([row,{...row,...bad}],classify,[]));
  for (const bad of [{ticks:0,parts:[]},{ticks:-1,parts:[label]},{ticks:1,parts:[{id:1}]}])
    assert.throws(() => scalarCosts([row],classify,[bad]));
});
