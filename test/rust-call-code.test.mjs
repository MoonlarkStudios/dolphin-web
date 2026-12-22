// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callOwners, callTrials, matchCallPlan, publicCode} from './desktop/machine/call-code.mjs';

test('identify the original call by both entry lists and all instructions, independent of ranks', () => {
  const owner = entry => ({row:{body:{entry, entries:[entry,entry+4],
    ops:[[entry,2],[entry+4,3]], wasmBytes:42}}});
  const refs = [owner(4),owner(16)];
  const caller = {body:{...refs[0].row.body, digest:'a'.repeat(64), direct:true, privateBytes:42}};
  const leaf = refs[1].row;
  assert.deepEqual(callOwners([leaf,caller],refs,true), [caller,leaf]);
  assert.deepEqual(callOwners([caller],refs,true), [caller,null]);
  for (const change of [{privateBytes:40}, {direct:undefined}, {digest:undefined}, {entries:[4]},
    {entry:8}, {ops:[[4,2],[8,0]]}])
    assert.throws(() => callOwners([{body:{...caller.body,...change}}],refs,true));
  for (const bad of [[caller,leaf,leaf], [caller,caller], [leaf], [caller,{body:{...leaf.body,
    digest:'f'.repeat(64)}}]]) assert.throws(() => callOwners(bad,refs,true));
});

test('allow regrouping but require the same recipe, grouped plan and native cost', () => {
  const recipe = 'a'.repeat(64);
  const pair = prepared => ({scene:'E', browser:'browser', builds:['native'], perTick:10,
    source:{inputs:'same',cpus:'8-11',siblings:[[8],[9],[10],[11]],
      result:{guest:{periods:[{ticks:17}]}, preparation:{prepared}}}});
  const before = pair({planDigest:'before'});
  const receipt = {planDigest:'grouped', blockInputs:{digest:'same'},
    call:{recipe, inventory:'b'.repeat(64), grouped:true}};
  const a = pair(receipt), b = pair({...receipt, rust:{changed:1}});
  matchCallPlan(before,a,b,recipe);
  for (const change of [{planDigest:'before'}, {planDigest:'different'}, {blockInputs:{digest:'other'}},
    {call:{...receipt.call,grouped:false}}, {call:{...receipt.call,inventory:'c'.repeat(64)}}])
    assert.throws(() => matchCallPlan(before,a,pair({...receipt,...change}),recipe));
  assert.throws(() => matchCallPlan(before,a,{...b,perTick:9},recipe));
});

test('static direct totals exclude the separately callable original leaf', () => {
  const body = {wasmBytes:13, optimizedBytes:27, control:{instructions:3},
    chrome:{indirectCalls:1,downcountReads:1,downcountWrites:2}, stateLike:{gprReads:1,gprWrites:2},
    stackMoves:{spills:0,reloads:1}};
  assert.equal(publicCode(body,body,true).instructions,3);
  assert.equal(publicCode(body,body,false).instructions,6);
  assert.equal(publicCode(body,null,false),null);
});

test('each diagnostic needs two scored orders in a direct compilation campaign', () => {
  for (const host of ['joint','material','live']) {
    for (const plan of ['pilot','repeat']) {
      const matches = callTrials(host,{cpus:'8-11',plan});
      assert.deepEqual(matches.map(([,t]) => t.pass),[1,2]);
    }
    assert.throws(() => callTrials(host,{cpus:'8-11',plan:'placement'}));
  }
  assert.throws(() => callTrials('unknown',{cpus:'8-11',plan:'pilot'}));
  for (const host of ['joint','live','reuse']) {
    const matches = callTrials(host,{cpus:'8-11',plan:'reuse'});
    assert.deepEqual(matches.map(([,t]) => t.pass),[1,2]);
  }
  assert.throws(() => callTrials('material',{cpus:'8-11',plan:'reuse'}));
  assert.throws(() => callTrials('reuse',{cpus:'8-11',plan:'pilot'}));
});
