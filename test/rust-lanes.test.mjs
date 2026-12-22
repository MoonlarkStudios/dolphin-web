// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {endianSelection} from './rust-regions/endian-routes.mjs';
import {gatherSchedule,laneEnvironment} from './rust-regions/gather-study.mjs';
import {checkLaneStores} from './rust-regions/swap.js';

test('each lane trial has one isolated selector and both launch orders',() => {
  const trials = gatherSchedule('8-11',1,'lanes');
  assert.equal(trials.length,60);
  for (const scene of 'ABCDE') {
    const sequence = pass => trials.filter(t => t.scene === scene && t.pass === pass).map(t => t.id);
    assert.deepEqual(sequence(0),['P','H']);
    assert.deepEqual(sequence(1),sequence(2).reverse());
    assert.deepEqual(sequence(1).sort(),[...'ABCDN']);
  }
  for (const id of 'PHABCD') {
    const env = laneEnvironment({id,scene:'B'},['disc','state'],'profile',
      {BENCH_ENDIAN:'B',BENCH_LANES:'stale',BENCH_GATHER_STORE:'timing'});
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_LANES,id);
    assert.equal(env.BENCH_ENDIAN,undefined);
    const probe = 'PH'.includes(id);
    assert.deepEqual(endianSelection(env),{id,lanes:true,probe,pair:probe ? 'hits' : 'timing'});
    assert.throws(() => endianSelection({...env,BENCH_ENDIAN:'A'}));
    assert.throws(() => endianSelection({...env,BENCH_PUBLIC_PAIR:'hits'}));
  }
});

function pair(register,local) {
  const offset = 160+16*register;
  const lo = 128 | (offset & 127), hi = offset >>> 7;
  const get = [32,0,32,local];
  return {input:[...get,57,3,lo,hi,...get,57,3,lo+8,hi],output:[...get,253,20,253,11,3,lo,hi]};
}

test('lane audit binds every byte and repeated relocation on both sides of a pair',() => {
  const a = pair(0,6), b = pair(31,55);
  const input = Uint8Array.of(1,...a.input,2,...b.input,3);
  const output = Uint8Array.of(1,...a.output,2,...b.output,3);
  const verify = (x = input,y = output,z = [0,12,12,24],at = 17) =>
    checkLaneStores(x,y,2,1,[2,0,1,3],[at,at,0,34].map(offset => ({offset})),z);
  assert.deepEqual(verify(),[1,13]);
  for (let i = 0; i < output.length; ++i) {
    const changed = output.slice();
    changed[i] ^= 1;
    assert.throws(() => verify(input,changed));
  }
  for (let i = 0; i < input.length; ++i) {
    const changed = input.slice();
    changed[i] ^= 1;
    assert.throws(() => verify(changed));
  }
  assert.throws(() => verify(input,output,[0,12,13,24]));
  assert.throws(() => verify(input,output,undefined,16));
  for (const {input:x,output:y} of [pair(-1,6),pair(32,6),pair(4,7),pair(5,56)])
    assert.throws(() => checkLaneStores([1,...x],[1,...y],1,1,[],[],[]));
});
