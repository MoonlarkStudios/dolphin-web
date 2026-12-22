// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {publicPairCounts,publicPairEvidence} from './rust-regions/public-pair-evidence.mjs';
import {markerGrowth} from './rust-regions/public-pair.js';

const digest = '1'.repeat(64), source = '2'.repeat(64), input = '3'.repeat(64);
const output = '4'.repeat(64), roster = '5'.repeat(64), other = '6'.repeat(64);
const visits = {P:[70,3,2,69],H:[77,4,0,75]};

function fixture() {
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:2000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:1900,outputBytes:1700};
  const regions = {entries:20,compiled:3,modules:3,total:3,refused:0,deferred:0,codeBytes:2900,bytes:3300};
  const config = {combined:true,weighted:{proof,plan,planDigest:digest,regions,batch},
    evidence:{...audit,tables},outputTables:tables};
  const check = publicPairEvidence({config},{source});
  return (id,edit = () => {}) => {
    const probe = id === 'P' || id === 'H', fifo = 'CDH'.includes(id), control = 'AC'.includes(id);
    const mode = probe ? 'hits' : control ? 'control' : 'timing';
    const marked = probe ? 84 : 0;
    const added = fifo ? (control ? 400 : 401) : 0;
    const growth = added+(control ? 0 : 420+marked+(probe ? 1 : 0));
    const codeBytes = regions.codeBytes+growth;
    const placement = {applied:true,plan,batch,proof:{...proof,...(probe && {tables})},
      ...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:regions.bytes+growth,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      gather:{link:1,modules:3,mode:fifo ? 'timing' : 'control',added,sites:17,helpers:4,
        bytes:codeBytes,digest:control ? digest : roster},
      publicPair:{mode,input,output,source,before:600,after:1000,marked,hintBytes:0,setupMs:fifo ? 3.5 : 2}};
    const row = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:3,mapped:20}},
      ...(probe && {rustPairCalls:visits[id],rustHits:visits[id].reduce((a,b) => a+b)})});
    const trial = {id,pass:probe ? 0 : 1};
    edit(row.preparation.prepared,row,trial);
    return check(trial,row);
  };
}

function grow(p,row,n) {
  p.bytes += n;
  p.codeBytes += n;
  p.gather.bytes += n;
  row.guest.regions.bytes += n;
}

test('marker accounting bounds changes in function, hint and section lengths',() => {
  for (const [after,hintBytes,min,max] of [[35918,0,76,77],[16380,0,77,78],[16380,2,79,81]]) {
    for (let bytes=75;bytes<=82;++bytes)
      assert.equal(markerGrowth({after,marked:76,hintBytes},bytes),bytes >= min && bytes <= max);
  }
});

test('only four safe public visit counters leave the probe, including guard refusals',() => {
  const counts = [3,0,0,3];
  const report = publicPairCounts(counts,6);
  counts[0] = 5;
  assert.deepEqual(report,[3,0,0,3]);
  for (const [array,hits] of [
    [[0,0,1,2],3],[[1,0,0,0],2],[[1,0,0],1],[[1,0,0,0,0],1],[[1,,0,0],1],
    [[1,-1,0,0],0],[[1,0.5,0.5,0],2],[[Number.MAX_SAFE_INTEGER,1,0,0],2**53],
    [Object.assign([1,0,0,0],{extra:0}),1]
  ]) assert.throws(() => publicPairCounts(array,hits));
});

test('two verified probes precede both timing orders with distinct active and control rosters',() => {
  const run = fixture();
  assert.throws(() => run('A'));
  assert.throws(() => run('H'));
  assert.deepEqual(run('P'),visits.P);
  assert.throws(() => run('P'));
  assert.throws(() => run('B'));
  assert.deepEqual(run('H'),visits.H);
  for (const id of 'DCBAABCD') assert.equal(run(id),undefined);
  assert.throws(() => run('H'));
  assert.throws(() => run('A',(_p,_r,t) => t.pass = 0));
  assert.throws(() => run('A',(_p,_r,t) => t.id = 'unknown'));
});

test('bind both diagnostics to the source, audited five passes, markers and FIFO receipts',() => {
  const run = fixture();
  for (const edit of [
    p => p.planDigest = other,p => p.regionCompiler.mask++,p => p.placement.applied = false,
    p => p.placement.audit.net++,p => p.placement.proof.tables.digest = other,
    p => p.placement.outputTables.fres++,p => p.placement.batch.inputBytes++,
    p => p.publicPair.source = other,p => p.publicPair.input = 'invalid',p => p.publicPair.output = input,
    p => p.publicPair.marked = 0,p => p.publicPair.marked--,p => p.publicPair.setupMs = -1,
    p => p.publicPair.hintBytes = -1,p => p.publicPair.hintBytes = 169,
    p => p.publicPair.extra = true,p => p.publicPair.before = 0,p => p.publicPair.after = 600,
    p => p.gather.mode = 'timing',p => p.gather.link++,p => p.gather.added++,p => p.gather.bytes++,
    p => p.gather.modules++,p => p.gather.helpers = 10,p => p.gather.sites = 1,
    (p,r) => grow(p,r,-22),(_p,r) => r.rustHits++,(_p,r) => r.rustGather = {},
    (_p,r) => r.rustPairCalls[0] = 0,(_p,_r,t) => t.pass++
  ]) assert.throws(() => run('P',edit));
  run('P');
  for (const edit of [
    p => p.publicPair.input = other,p => p.publicPair.output = other,p => p.publicPair.before++,
    p => p.publicPair.after--,p => p.publicPair.marked -= 2,p => p.publicPair.mode = 'control',
    p => p.publicPair.hintBytes++,
    p => p.gather.mode = 'control',p => p.gather.sites++,p => p.gather.digest = other,
    p => p.gather.added++,p => p.placement.audit.net++,p => p.placement.outputTables.digest = other,
    (p,r) => grow(p,r,1),(_p,r) => r.rustPairCalls.pop()
  ]) assert.throws(() => run('H',edit));
  run('H');
});

test('timings hold candidate, installation, placement and per-class helper roster fixed',() => {
  const run = fixture();
  run('P');
  run('H');
  for (const edit of [
    p => p.publicPair.output = other,p => p.publicPair.input = other,p => p.publicPair.source = other,
    p => p.publicPair.mode = 'timing',p => p.publicPair.marked = 84,p => p.publicPair.setupMs = NaN,
    p => p.modules++,p => p.entries++,p => p.compiled++,p => p.total++,p => p.invalid++,
    p => p.bytes++,p => p.planDigest = other,p => p.placement.plan.moved++,p => p.placement.applied = false,
    p => p.placement.batch.digest = other,p => p.placement.proof.digest = other,
    p => p.placement.audit = {},p => p.placement.outputTables = {},p => p.placement.proof.tables = {},
    p => p.registerRun = {},p => p.dispatchExit = {},p => p.loadGroup = {},p => p.rust = {},
    (p,r) => grow(p,r,1),(_p,r) => r.guest.regions.installed++,(_p,r) => r.guest.regions.mapped++,
    (_p,r) => r.guest.regions.bytes++,(_p,r) => r.rustHits = 0,(_p,r) => r.rustPairCalls = []
  ]) assert.throws(() => run('A',edit));
  run('A');
  assert.throws(() => run('C',p => p.gather.digest = roster));
  assert.throws(() => run('C',p => p.gather.added--));
  run('C');
  assert.throws(() => run('B',p => p.gather.digest = digest));
  assert.throws(() => run('B',(p,r) => grow(p,r,-21)));
  assert.throws(() => run('B',(p,r) => grow(p,r,-2)));
  assert.throws(() => run('B',(p,r) => grow(p,r,-1)));
  assert.throws(() => run('B',(p,r) => grow(p,r,2)));
  run('B');
  assert.throws(() => run('D',(p,r) => grow(p,r,1)));
  assert.throws(() => run('D',p => p.gather.added++));
  assert.throws(() => run('D',(p,r) => {
    p.gather.added += 2;
    grow(p,r,2);
  }));
  run('D');
  for (const id of ['C','D']) assert.throws(() => run(id,(p,r) => {
    p.gather.added++;
    grow(p,r,1);
  }));
});
