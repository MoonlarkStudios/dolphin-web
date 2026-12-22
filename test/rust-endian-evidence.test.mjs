// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {endianEvidence} from './rust-regions/endian-evidence.mjs';
import {bindEndian} from './rust-regions/endian.js';

const digest = '1'.repeat(64), source = '2'.repeat(64), input = '3'.repeat(64), output = '4'.repeat(64);
function fixture(firstPass) {
  const laneStudy = Boolean(firstPass);
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:2000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:1900,outputBytes:1700};
  const regions = {entries:20,compiled:3,modules:3,total:3,refused:0,deferred:0,codeBytes:2900,bytes:3300};
  const config = {combined:true,weighted:{proof,plan,planDigest:digest,regions,batch},
    evidence:{...audit,tables},outputTables:tables};
  const verify = endianEvidence({config},{source},firstPass);
  return (id,mutate = () => {}) => {
    const probe = id === 'P' || id === 'H';
    const both = 'DH'.includes(id) || laneStudy && id === 'C';
    const loads = both ? 15 : !laneStudy && id === 'B' ? 14 : 0;
    const others = both ? 13 : id === 'C' ? 12 : 0;
    const loadBodies = loads ? 4 : 0, otherBodies = others ? 3 : 0;
    const vectorBodies = loads && others ? 6 : loadBodies+otherBodies;
    const lanes = laneStudy && 'BDH'.includes(id) ? 8 : 0, laneBodies = lanes ? 3 : 0;
    const changed = laneBodies && vectorBodies ? 7 : vectorBodies+laneBodies;
    const marked = id === 'H' ? (laneStudy ? 9 : 7)*19 : 0;
    const endian = {id,fragments:11,skipped:1,changed,loads,others,loadBodies,otherBodies,marked,
      bodyBytes:0,hintBytes:0,setupMs:1.2,...(firstPass === 'bias' ? {biases:lanes,biasBodies:laneBodies,vectorBodies} :
        laneStudy && {lanes,laneBodies,vectorBodies})};
    const added = 401;
    const growth = added+420+(probe ? 76 : 0)+marked+10*vectorBodies-7*loads-11*others-(firstPass === 'bias' ? 0 : 5*lanes);
    const codeBytes = regions.codeBytes+growth;
    const placement = {applied:true,plan,batch,proof:{...proof,...(probe && {tables})},
      ...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:regions.bytes+growth,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      gather:{link:1,modules:3,mode:'timing',added,sites:17,helpers:4,bytes:codeBytes,digest},
      publicPair:{mode:probe ? 'hits' : 'timing',input,output,source,before:600,after:1000,
        marked:probe ? 76 : 0,hintBytes:0,setupMs:2},endian};
    const row = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:3,mapped:20}},
      ...(probe && {rustPairCalls:[50,2,3,1],rustHits:id === 'P' ? 56 : 80}),
      ...(id === 'H' && {rustEndian:[20,4]})});
    mutate(row.preparation.prepared,row);
    return verify({id,pass:probe ? 0 : 1},row);
  };
}

test('signed guards keep the same body size and edit counts in both compositions',() => {
  const run = fixture('bias');
  run('P');
  assert.throws(() => run('H',p => p.endian.biases = 0));
  assert.throws(() => run('H',p => { p.endian.lanes = p.endian.biases; delete p.endian.biases; }));
  run('H');
  assert.throws(() => run('B',p => { p.endian.bodyBytes--;p.endian.hintBytes++; }),/fixed width/);
  assert.throws(() => run('B',p => p.endian.biases--),/selection/);
  assert.throws(() => run('C',p => p.endian.biases++));
  assert.throws(() => run('D',p => p.endian.biasBodies++),/selection/);
  for (const id of 'BADCCDAB') assert.equal(run(id),undefined);
});

test('lane study holds each class of edits fixed with and without the other class',() => {
  const run = fixture('lanes');
  assert.deepEqual(run('P'),[50,2,3,1]);
  for (const edit of [p => p.endian.lanes = 0,p => p.endian.vectorBodies++,
    p => p.endian.laneBodies = 9,p => p.endian.changed = 5,p => delete p.endian.lanes,
    (_,row) => { row.rustEndian[0] = 0; row.rustHits -= 20; }])
    assert.throws(() => run('H',edit));
  assert.deepEqual(run('H'),[50,2,3,1,20,4]);
  // Changing only the counts while compensating the reported size
  // cannot conceal a failed composition.
  for (const [id,key,size] of [['B','lanes',5],['C','loads',7],['D','others',11]])
    assert.throws(() => run(id,p => { p.endian[key]--; p.endian.hintBytes -= size; }),/selection/);
  for (const id of 'BCDAADCB') assert.equal(run(id),undefined);
  assert.throws(() => run('A',p => delete p.endian.vectorBodies));
});

test('require disjoint positive witnesses before accepting unmarked vector timings in either order',() => {
  const run = fixture();
  assert.throws(() => run('H'));
  assert.deepEqual(run('P'),[50,2,3,1]);
  assert.throws(() => run('A'));
  for (const edit of [
    p => p.endian.skipped++, p => p.endian.fragments--, p => p.endian.changed++,
    p => p.endian.others = 0, p => p.endian.marked = 0, p => p.publicPair.marked -= 2,
    p => p.gather.digest = source, p => p.placement.proof.tables.digest = source,
    (_,r) => { r.rustEndian[1] = 0; r.rustHits -= 4; }, (_,r) => r.rustHits++
  ]) assert.throws(() => run('H',edit));
  assert.deepEqual(run('H'),[50,2,3,1,20,4]);
  for (const id of 'DCBABACD') assert.equal(run(id),undefined);
  for (const id of 'ABCD') for (const edit of [
    p => p.endian.id = 'P', p => p.endian.marked++, p => p.endian.loadBodies++, p => p.endian.loads++,
    p => p.endian.setupMs = NaN, p => p.endian.hintBytes++, p => p.placement.batch.digest = source,
    p => p.publicPair.output = source, p => p.gather.added++, p => p.gather.mode = 'control',
    (_,r) => r.rustEndian = [0,0], (_,r) => r.guest.regions.bytes++
  ]) assert.throws(() => run(id,edit));
});

test('protect direct secondary entries and refuse stale bindings, counters and ambiguous owners',() => {
  const core = {HEAPU8:new Uint8Array(new SharedArrayBuffer(128))};
  const entry = 12;
  const fragment = {entry:4,entries:[entry]};
  const only = bindEndian(core,null,'D',undefined,entry);
  assert.equal(only.lower([fragment])[0],fragment);
  assert.equal(only.report().skipped,1);
  assert.throws(() => only.report());
  assert.throws(() => only.lower([fragment]));
  assert.throws(() => only.snapshot());
  const bad = bindEndian(core,null,'A',undefined,entry);
  bad.lower([fragment,fragment]);
  assert.throws(() => bad.report());
  assert.throws(() => bindEndian(core,null,'A',() => {},entry));
  assert.throws(() => bindEndian(core,null,'H',undefined,entry));
});
