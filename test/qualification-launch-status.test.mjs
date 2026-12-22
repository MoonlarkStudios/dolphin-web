// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {launchStatus,verifyStatus} from './qualification/romd/launch-status.mjs';
import {schedule} from './qualification/run.mjs';

// Like frame.evaluate, use only the serialized function and copy its reply.
const expected = {abi:'register_save_v1',sha256:'c'.repeat(64),apply:true};
function sample(Module,receipt = expected) {
  const window = Module ? {EJS_emulator:{Module}} : {};
  return structuredClone(runInNewContext('('+launchStatus.toString()+')(receipt)',{window,receipt}));
}

function core() {
  return {
    presentation:{stats:{active:true,direct:true,frames:17}},
    dolphinRegions:() => ({state:'ready',modules:4,chained:33,private:'private detail'}),
    dolphinDirect:() => ({...expected,mark:false,captured:9,packets:5,candidates:1,
      matched:0,changed:0,label:'private detail'}),
    dolphinQualification:() => ({state:'ready',changed:0,identity:'private detail'})
  };
}

test('a ready player with zero direct matches can be inspected without a fence', () => {
  const live = core();
  const reads = [];
  const player = new Proxy(live,{get(target,key) {
    reads.push(key);
    return target[key];
  }});
  const raw = sample(player);
  assert.deepEqual(reads,['presentation','dolphinRegions','dolphinDirect','dolphinQualification']);
  assert.doesNotMatch(JSON.stringify(raw),/private detail/);
  const status = verifyStatus(raw);
  assert.equal(status.regionState,'ready');
  assert.equal(status.frames,17);
  assert.equal(status.chained,33);
  assert.equal(status.regions.modules,4);
  assert.equal(status.compilerState,'ready');
  assert.equal(status.compiler.changed,0);
  assert.deepEqual(status.direct,{verified:true,captured:9,packets:5,candidates:1,matched:0,changed:0});
  assert.equal(status.directReadFailed,false);
  raw.direct.matched = 1;
  assert.equal(status.direct.matched,0);
});

test('missing hooks, unrecognized states and thrown reads stay distinct and private', () => {
  const missing = verifyStatus(sample());
  assert.equal(missing.regionState,'missing');
  assert.equal(missing.chained,null);
  assert.equal(missing.direct,null);
  assert.equal(missing.directReadFailed,false);
  const fail = () => { throw Error('private detail'); };
  const raw = sample({...core(),dolphinRegions:() => ({state:'private detail',chained:'private detail'}),
    dolphinDirect:fail,dolphinQualification:fail});
  assert.doesNotMatch(JSON.stringify(raw),/private detail/);
  const status = verifyStatus(raw);
  assert.equal(status.frames,17);
  assert.equal(status.regionState,'unknown');
  assert.equal(status.chained,null);
  assert.equal(status.direct,null);
  assert.equal(status.directReadFailed,true);
  assert.equal(status.compilerState,'read-error');
  const partial = verifyStatus(sample({...core(),get presentation() { return fail(); },dolphinRegions:fail}));
  assert.equal(partial.presentationReadFailed,true);
  assert.equal(partial.regionState,'read-error');
  assert.equal(partial.direct.captured,9);
});

test('host rejects extra fields, invalid counts, forged states and inconsistent replies', () => {
  const valid = sample(core());
  const reject = input => assert.throws(() => verifyStatus(input),{message:'Invalid launch status'});
  for (const frames of [-1,1.5,Infinity,NaN,2**53,'17',true]) reject({...valid,frames});
  reject({...valid,chained:-1});
  reject({...valid,regionState:'private detail'});
  reject({...valid,compilerState:'preparing'});
  reject({...valid,private:'private detail'});
  reject({...valid,directReadFailed:true});
  reject({...valid,direct:{...valid.direct,matched:'0'}});
  reject({...valid,compiler:{...valid.compiler,source:'private detail'}});
  reject({...valid,regions:{...valid.regions,modules:NaN}});
  reject({...valid,get active() { throw Error('private detail'); }});
});

test('a zero-frame startup can be diagnosed but a foreign direct receipt cannot qualify',() => {
  const live = core();
  live.presentation.stats.frames = 0;
  live.dolphinRegions = () => ({state:'failed',chained:0});
  const status = verifyStatus(sample(live));
  assert.equal(status.frames,0);
  assert.equal(status.regionState,'failed');
  for (const wrong of [null,{...expected,sha256:'d'.repeat(64)},{...expected,apply:false},
    {...expected,abi:'paired_v1'}]) assert.throws(() => verifyStatus(sample(live,wrong)),/Invalid launch/);
  live.dolphinDirect = () => ({...expected,mark:true});
  assert.throws(() => verifyStatus(sample(live)),/Invalid launch/);
});

test('unsupported direct mode can coexist with working C++ regions',() => {
  const live = core();
  live.dolphinQualification = () => ({state:'unsupported',changed:0});
  const status = verifyStatus(sample(live));
  assert.equal(status.compilerState,'unsupported');
  assert.equal(status.regionState,'ready');
  assert.equal(status.direct.changed,0);
});

test('startup uses isolated diagnostic arms and a fixed three-second interval',() => {
  const arms = schedule('startup','pair',3);
  assert.deepEqual(arms.map(a => a.variant),['baseline','rust']);
  for (const variant of ['baseline','rust','release'])
    assert.deepEqual(schedule('startup',variant,3),[{variant,profile:'reference',motion:false}]);
  for (const args of [['pair',15],['pair',3,'reference'],['pair',3,undefined,'--no-motion'],
    ['combined',3],['rust-inline',3]]) assert.throws(() => schedule('startup',...args));
});
