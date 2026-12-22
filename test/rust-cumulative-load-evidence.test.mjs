// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {cumulativeLoadEvidence} from './rust-regions/cumulative-load-evidence.mjs';

const hash = digit => digit.repeat(64);
const recipe = {entry:0x80001000,source:hash('2')};
const proof = {bytes:86688,candidate:86989,marked:87325,emission:hash('d'),
  sites:[{added:150,loads:3,markers:168},{added:143,loads:3,markers:168}],
  arms:{neither:{bytes:86688,applied:hash('a')},first:{bytes:86842,applied:hash('b')},
    second:{bytes:86835,applied:hash('c')},both:{bytes:86989,applied:hash('d')},
    padded:{bytes:86989,applied:hash('e')}}};
const regions = {entries:20,compiled:3,modules:3,total:4,refused:1,deferred:0,codeBytes:120000,bytes:121000};
const original = {digest:hash('1'),entries:20,members:12,fragments:12,claimed:11,continuations:0,
  bytes:130000,relocations:90};
const tables = {digest:hash('1'),fres:0,frsqrte:0}, audit = {net:500};
const batch = {digest:hash('1'),fragments:11,inputBytes:130000,outputBytes:110000};
const plan = {digest:hash('3'),moved:2}, planDigest = hash('4');
const config = {combined:true,browser:'Chromium',weighted:{regions,plan,planDigest,proof:original,batch},
  evidence:{...audit,tables},outputTables:tables};

function row(id) {
  const probe = id === 'P', control = id === 'A';
  const mode = {P:'probe',A:'neither',B:'neither',C:'padded',D:'both'}[id];
  const added = control ? 0 : 401;
  const markers = probe ? 304 : 0, marked = probe ? 76 : 0;
  const loadGrowth = mode === 'neither' ? 0 : 301+markers;
  const growth = loadGrowth+added+(control ? 0 : 420+marked);
  const codeBytes = regions.codeBytes+growth;
  const prepared = {...regions,codeBytes,bytes:regions.bytes+growth,declined:0,invalid:0,stale:0,
    regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},planDigest,
    placement:{plan,batch,applied:true,proof:{...original,...(probe && {tables})},
      ...(probe && {audit,outputTables:tables})},
    publicPair:{mode:probe ? 'hits' : control ? 'control' : 'timing',source:recipe.source,
      input:hash('5'),output:hash('6'),before:600,after:1000,marked,hintBytes:0,setupMs:probe ? 5 : 3.5},
    gather:{mode:control ? 'control' : 'timing',link:1,helpers:4,sites:17,added,modules:3,
      bytes:codeBytes,digest:control ? hash('7') : hash('8')},
    loadSetupMs:probe ? 0 : 2.5,loadGroup:{mode,markers,added:293,emission:proof.emission,
      ...(!probe && {applied:proof.arms[mode].applied})}};
  return structuredClone({browser:config.browser,preparation:{prepared},
    guest:{regions:{bytes:codeBytes,queued:3,installed:3,mapped:20},thread:{all:{}}},
    ...(probe && {rustHits:16,rustPairCalls:[7,1,0,1],rustLoads:[3,3,3,0,0,3,4,4,4,0,0,4]})});
}

function admit(edit = () => {}) {
  const admission = row('P'), replay = structuredClone(proof), pair = {...recipe};
  edit(admission.preparation.prepared,admission,replay,pair);
  const verify = cumulativeLoadEvidence({config},replay,admission,pair);
  return (id,alter = () => {},pass = 1) => {
    const current = row(id), trial = {id,pass,scene:'D'};
    alter(current.preparation.prepared,current,trial);
    const before = structuredClone(current);
    assert.equal(verify(trial,current),undefined);
    assert.deepEqual(current,before);
  };
}

function grow(p,r,n) {
  p.codeBytes += n;
  p.bytes += n;
  p.gather.bytes += n;
  r.guest.regions.bytes += n;
}

test('one combined admission binds both orders and freezes the evidence',() => {
  let probe, replay;
  const run = admit((p,_r,a) => { probe = p; replay = a; });
  probe.placement.batch.digest = hash('f');
  probe.publicPair.output = hash('f');
  probe.gather.digest = hash('f');
  replay.arms.padded.applied = hash('f');
  for (const id of 'ABCD') run(id);
  for (const id of 'DCBA') run(id,p => { p.publicPair.setupMs++; p.loadSetupMs++; },2);
});

test('reject invalid placement audit, source, load framing and aliased padding',() => {
  for (const edit of [
    p => p.placement.proof.tables.fres++,p => p.placement.outputTables.digest = hash('f'),
    p => p.placement.batch.digest = hash('f'),p => p.placement.plan.moved++,p => p.placement.audit.net++,
    p => p.placement.extra = true,p => p.planDigest = hash('f'),p => p.regionCompiler.mask++,
    p => p.gather.mode = 'control',p => p.publicPair.mode = 'timing',p => p.publicPair.marked = 0,
    p => p.publicPair.source = hash('f'),p => p.loadGroup.mode = 'both',p => p.loadGroup.markers = 0,
    p => p.loadGroup.applied = hash('a'),p => p.loadGroup.emission = hash('f'),p => delete p.loadSetupMs,
    (_p,r) => delete r.rustPairCalls,(_p,r) => delete r.rustLoads,(_p,r) => r.rustGather = {},
    (_p,r) => r.guest.regions.queued++,(p,r) => grow(p,r,-21),
    (_p,_r,a) => a.arms.padded.applied = a.emission,(_p,_r,a) => a.arms.padded.bytes++,
    (_p,_r,a) => delete a.arms.padded,(_p,_r,a) => a.arms.first.bytes--,
    (_p,_r,a) => a.arms.neither.applied = 'unknown',(_p,_r,a) => a.sites[0].added++,
    (_p,_r,_a,pair) => pair.entry++,(_p,_r,_a,pair) => pair.source = hash('f')
  ]) assert.throws(() => admit(edit));
});

test('timings reject diagnostic channels, changed placement, wrong modes and receipt substitutions',() => {
  const run = admit();
  for (const id of 'ABCD') {
    for (const edit of [
      p => p.loadGroup.markers++,p => p.loadGroup.added++,p => p.loadGroup.emission = hash('a'),
      p => p.loadGroup.applied = hash('f'),p => p.loadGroup.extra = true,p => p.loadSetupMs = -1,
      p => p.gather.mode = 'hits',p => p.gather.link++,p => p.gather.helpers++,p => p.gather.sites++,
      p => p.publicPair.output = hash('f'),p => p.publicPair.input = hash('f'),p => p.publicPair.after++,
      p => p.publicPair.marked = 76,p => p.publicPair.setupMs = NaN,p => p.publicPair.hintBytes++,
      p => p.placement.proof.tables = tables,p => p.placement.proof.digest = hash('f'),
      p => p.placement.audit = audit,p => p.placement.batch.digest = hash('f'),p => p.planDigest = hash('f'),
      p => p.privateReturn = {},p => p.registerRun = {},p => p.rustSource = {},p => p.dispatchExit = {},
      (_p,r) => r.browser = 'Other',(_p,r) => r.rustHits = 0,(_p,r) => r.rustPairCalls = [],
      (_p,r) => r.rustLoads = [],(_p,r) => r.guest.thread.all.cpuProfile = {},
      (_p,_r,t) => t.scene = 'A',(_p,_r,t) => t.pass = 0,(_p,_r,t) => t.id = 'P'
    ]) assert.throws(() => run(id,edit));
    run(id);
  }
  assert.throws(() => run('A',p => p.gather.digest = hash('8')));
  assert.throws(() => run('B',p => p.publicPair.mode = 'control'));
  assert.throws(() => run('C',p => p.loadGroup.applied = proof.emission));
  assert.throws(() => run('D',p => p.loadGroup.applied = proof.arms.padded.applied));
});

test('check queue, helper roster, FIFO and paired framing independently of total installed bytes',() => {
  const run = admit();
  run('A');
  run('B');
  for (const id of 'ABCD') {
    for (const edit of [
      p => p.modules++,p => p.entries++,p => p.refused++,p => p.stale++,p => p.gather.bytes++,
      p => p.gather.digest = hash('f'),p => p.bytes++,p => p.gather.added++,
      (_p,r) => r.guest.regions.queued--,(_p,r) => r.guest.regions.installed--,
      (_p,r) => r.guest.regions.invalid = 1,(_p,r) => r.guest.regions.mapped--,
      (p,r) => grow(p,r,-1),(p,r) => grow(p,r,1),(p,r) => { grow(p,r,1); p.gather.added++; }
    ]) assert.throws(() => run(id,edit));
  }
  assert.throws(() => run('D',(p,r) => grow(p,r,-301)));
  assert.throws(() => admit()('C',(p,r) => grow(p,r,-2)));
  assert.throws(() => admit()('B',(p,r) => { grow(p,r,1); p.gather.added++; }));
  // Before FIFO insertion the marked paired body crossed a length
  // boundary. With FIFO inserted both versions already crossed it.
  const boundary = admit(p => p.gather.added--);
  for (const id of 'BCD') boundary(id);
});
