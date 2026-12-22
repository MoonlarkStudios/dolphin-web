// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gprFlow,registerFlow} from './desktop/machine/return-flow.mjs';

const d = (op,t,a) => (op*2**26 + (t << 21) + (a << 16)) >>> 0;
const bl = 0x48000001, blr = 0x4e800020, unknown = 0;
const set = r => d(14,r,0);
const load = (t,a) => d(32,t,a);
const store = (s,a) => d(36,s,a);

test('a live-through candidate excludes callee writes and any incomplete path', () => {
  const caller = [store(31,1),bl], leaf = [set(1),blr], next = [store(31,1)];
  assert.equal(registerFlow(caller,leaf,next).untouched,0x80000000);
  assert.equal(registerFlow([set(31),bl],leaf,next).overwritten,0x80000000);
  for (const [a,b,c] of [[[unknown,bl],leaf,next],[caller,[unknown,blr],next],
    [caller,leaf,[...next,unknown]],[caller,[set(31),set(1),blr],next]])
    assert.equal(registerFlow(a,b,c).untouched,0);
});

test('GPR flow reads original arguments before writes and counts each definition once', () => {
  assert.deepEqual(gprFlow([set(1),set(31),bl],[load(31,31),store(31,1),store(31,1),blr],
    [store(31,1)]),{args:2,results:1,stackRestored:false,complete:true});
  assert.deepEqual(gprFlow([set(1),bl],[set(1),load(4,1),blr],[set(4),store(4,0)]),
    {args:0,results:0,stackRestored:false,complete:true});
  assert.deepEqual(gprFlow([set(1),bl],[d(37,1,1),blr],[load(4,1)]),
    {args:1,results:1,stackRestored:false,complete:true});
});

test('separates an exact r1 round trip from new results and preserves other argument matches', () => {
  const push = d(37,1,1) | 0xffe0, pop = d(14,1,1) | 32;
  const review = body => gprFlow([set(3),bl],[...body,blr],[store(4,1)]);
  assert.deepEqual(review([push,load(4,3),pop]),
    {args:1,results:1,stackRestored:true,complete:true});
  assert.equal(review([push,pop+1]).results,1);
  assert.equal(review([push,set(1),pop]).stackRestored,false);
  assert.equal(review([push,unknown,pop]).stackRestored,false);
  assert.equal(review([d(37,3,1) | 0xffe0,pop]).stackRestored,false);
});

test('r0 is a literal only at the appropriate operands and PSQ operands are addresses', () => {
  assert.equal(gprFlow([set(0),bl],[load(1,0),blr],[]).args,0);
  assert.equal(gprFlow([set(0),bl],[store(0,0),blr],[]).args,1);
  assert.equal(gprFlow([set(0),bl],[d(11,0,0),blr],[]).args,1);
  assert.equal(gprFlow([set(5),set(9),bl],[d(56,5,9),d(60,5,9),blr],[]).args,1);
});

test('unknown operations cut the relevant prefix and suffix without hiding adjacent matches', () => {
  assert.deepEqual(gprFlow([set(3),unknown,set(5),bl],[store(3,5),unknown,set(9),blr],
    [store(9,0)]),{args:1,results:1,stackRestored:false,complete:false});
  assert.deepEqual(gprFlow([set(3),bl],[unknown,store(3,5),set(9),unknown,blr],
    [store(9,0)]),{args:0,results:0,stackRestored:false,complete:false});
  assert.deepEqual(gprFlow([set(3),bl],[load(3,3),0x4d820020],[store(3,0)]),
    {args:1,results:null,complete:false});
});
