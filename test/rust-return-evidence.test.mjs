// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {loadEvidence,returnEvidence} from './rust-regions/return-evidence.mjs';
import {loadArms} from './rust-regions/load-routes.mjs';
import {loadEnvironment} from './rust-regions/gather-study.mjs';
import {returnSchedule} from './rust-regions/return-orders.mjs';

const modes = {A:'cpp',B:'original',C:'copy',D:'budget'};
const digest = n => n.repeat(64);
const proof = {cpp:{bytes:90000,digest:digest('a')},original:{bytes:86688,digest:digest('b')},
  copy:{bytes:87067,digest:digest('c')},budget:{bytes:87148,digest:digest('d')},
  marked:{bytes:87232,digest:digest('e')}};

const loadProof = {bytes:86688,candidate:86989,sites:[{added:150},{added:143}],emission:digest('d'),
  arms:{neither:{bytes:86688,applied:digest('a')},first:{bytes:86842,applied:digest('b')},
    second:{bytes:86835,applied:digest('c')},both:{bytes:86989,applied:digest('d')}}};

function fixture(editMarked = () => {},loads = false) {
  const browser = 'chromium', planDigest = digest('1');
  const regions = {entries:20,compiled:3,modules:3,total:5,refused:1,deferred:1,
    codeBytes:120000,bytes:121000};
  const weighted = {planDigest,regions};
  const grouped = {planDigest,regions:{...regions,codeBytes:125000,bytes:126000}};
  const config = {browser,combined:true,weighted};
  const placement = {applied:true,plan:{digest:digest('2'),moved:2},proof:{digest:digest('3'),claimed:11}};
  const batch = {digest:digest('4'),fragments:11,inputBytes:130000,outputBytes:110000};
  const tables = {digest:digest('5'),fres:1,frsqrte:2};
  const marked = structuredClone({planDigest,privateReturn:{mode:'probe',proof},placement:{...placement,batch,
    audit:{net:10},outputTables:tables,proof:{...placement.proof,tables}}});
  if (loads) {
    delete marked.privateReturn;
    marked.loadGroup = {mode:'probe',added:293,emission:loadProof.emission,markers:336};
  }
  editMarked(marked);
  const before = structuredClone(marked);
  const verify = (loads ? loadEvidence : returnEvidence)({config,grouped},loads ? loadProof : proof,
    {preparation:{prepared:marked}});
  assert.deepEqual(marked,before);
  return (id,edit = () => {}) => {
    const trial = {id,pass:1,scene:'D'};
    const base = !loads && id === 'A' ? grouped.regions : regions;
    const growth = loads ? {A:0,B:154,C:147,D:301}[id] : {A:0,B:0,C:379,D:460}[id];
    const codeBytes = base.codeBytes+growth;
    const prepared = {...base,codeBytes,bytes:base.bytes+growth,stale:0,declined:0,invalid:0,planDigest,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},
      placement:id === 'A' ? placement : {...placement,batch},privateReturn:{mode:modes[id],proof}};
    if (loads) {
      delete prepared.privateReturn;
      prepared.placement = {...placement,batch};
      prepared.loadSetupMs = 1;
      prepared.loadGroup = {mode:loadArms[id],added:293,emission:loadProof.emission,
        markers:0,applied:loadProof.arms[loadArms[id]].applied};
    }
    const row = structuredClone({browser,preparation:{prepared},guest:{regions:{
      installed:3,queued:3,mapped:20,bytes:codeBytes}}});
    edit(row.preparation.prepared,row,trial);
    const snapshot = structuredClone(row);
    const result = verify(trial,row);
    assert.deepEqual(row,snapshot);
    return result;
  };
}

test('unmarked load timing binds each arm to the exact two installed bodies and the fixed batch',() => {
  const run = fixture(undefined,true);
  for (const id of 'ABCD') {
    assert.equal(run(id),undefined);
    for (const edit of [p => p.loadGroup.applied = digest('f'),p => p.loadGroup.markers++,
      p => p.loadGroup.mode = 'probe',p => p.loadGroup.added++,p => p.loadGroup.emission = digest('a'),
      p => delete p.placement.batch,p => p.codeBytes++,p => p.privateReturn = {},p => delete p.loadSetupMs,
      (_p,r) => r.rustLoads = [],(_p,r) => r.guest.regions.mapped++]) assert.throws(() => run(id,edit));
    const env = loadEnvironment({id,scene:'D'},['disc','state'],'profile',{BENCH_PLACEMENT_PROBE:'loads'});
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_LOAD_GROUP,loadArms[id]);
    assert.equal(env.BENCH_PLACEMENT_PROBE,undefined);
  }
  const schedule = returnSchedule(0,'loadGroup');
  assert.throws(() => schedule('8-11',1,'privateReturn','D'));
  assert.throws(() => schedule('8-11',1,'loadGroup','E'));
  assert.equal(schedule('8-11',1,'loadGroup','D').map(t => t.id).join(''),'ABNCDDCNBA');
});

test('both timing passes use separate C++ and original bases and only the measured module delta',() => {
  const run = fixture();
  for (const id of 'ABCD') {
    assert.equal(run(id),undefined);
    assert.equal(run(id,(_p,_r,t) => t.pass = 2),undefined);
  }
  for (const trial of [{id:'P'},{id:'toString'},{scene:'C'},{pass:0},{pass:3}])
    assert.throws(() => run('D',(_p,_r,t) => Object.assign(t,trial)));
});

test('the marked receipt binds all five exact modules and every timing mode',() => {
  assert.throws(() => fixture(p => delete p.privateReturn.proof.cpp));
  assert.throws(() => fixture(p => p.privateReturn.mode = 'budget'));
  const run = fixture();
  for (const id of 'ABCD') {
    for (const k of Object.keys(proof)) {
      assert.throws(() => run(id,p => p.privateReturn.proof[k].digest = digest('f')));
      assert.throws(() => run(id,p => p.privateReturn.proof[k].bytes++));
    }
    assert.throws(() => run(id,p => p.privateReturn.mode = 'probe'));
    assert.throws(() => run(id,p => p.privateReturn.extra = true));
  }
});

test('timings retain exact translation, queue, plan and batch without audit or marker channels',() => {
  const run = fixture();
  assert.throws(() => run('A',p => p.placement.batch = {}));
  for (const edit of [
    p => delete p.placement.batch,p => p.placement.batch.digest = digest('7'),
    p => p.placement.batch.inputBytes++,p => p.placement.proof.claimed++,
    p => p.placement.proof.digest = digest('8'),p => p.placement.plan.moved++,
    p => p.placement.audit = {},p => p.placement.proof.tables = {},p => p.placement.outputTables = {},
    p => p.planDigest = digest('0'),p => p.regionCompiler.version++,p => p.gather = {},
    p => p.publicPair = {},p => p.loadGroup = {},p => p.rust = {},(_p,r) => r.rustHits = 0,
    (_p,r) => r.rustReturns = [],(_p,r) => r.privateExits = [],(_p,r) => r.outlineCounts = [],
    (_p,r) => r.browser = 'other',(_p,r) => r.guest.thread = {all:{cpuProfile:{}}}
  ]) assert.throws(() => run('B',edit));
});

test('installation agrees with both the reference roster and the live guest',() => {
  const run = fixture();
  for (const id of 'ABCD') {
    for (const k of ['modules','entries','compiled','total','refused','deferred','bytes','codeBytes',
      'invalid','declined','stale']) assert.throws(() => run(id,p => p[k]++));
    for (const k of ['installed','queued','mapped','bytes'])
      assert.throws(() => run(id,(_p,r) => r.guest.regions[k]++));
    assert.throws(() => run(id,(_p,r) => r.guest.regions.stale = 1));
    assert.throws(() => run(id,(p,r) => {
      p.bytes += 84;
      p.codeBytes += 84;
      r.guest.regions.bytes += 84;
    }));
  }
});
