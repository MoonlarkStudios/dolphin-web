// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {groupPlan} from './rust-regions/call-groups.js';
import {checkFrame, parentCompiler} from './rust-regions/parent-region.js';

test('the frame proof binds the complete prefix, surviving stores, exits and marker locations', () => {
  const prefix = [2,64,32,0,32,7,54,2,36];
  const pc = [32,0,32,78,54,2,0,32,0,32,78,54,2,4];
  const keep = [32,0,32,67,54,2,224,6,32,0,32,68,54,2,228,6];
  const budget = [32,0,32,65,54,2,240,5];
  const tail = new Array(29).fill(0);
  const body = parts => {
    const bytes = Uint8Array.from(parts.flat());
    return {bytes,heap:3,markers:[4,5,6,bytes.length]};
  };
  const original = body([prefix,pc,keep,budget,tail]), changed = body([prefix,keep,tail]);
  assert.equal(checkFrame(original,changed),changed);
  for (const action of [
    r => r.heap++,r => r.markers[2]++,r => r.bytes[2]++,
    r => r.bytes[12]++,r => r.bytes[r.bytes.length-1]++
  ]) {
    const bad = structuredClone(changed);
    action(bad);
    assert.throws(() => checkFrame(original,bad));
  }
  for (const at of [prefix.length,prefix.length+pc.length+keep.length]) {
    const bad = structuredClone(original);
    bad.bytes[at+3]++;
    assert.throws(() => checkFrame(bad,changed));
  }
});

function fixture() {
  // The parent uses discovery order. The fallthrough after block 0 is
  // block 2, with an unrelated label between them.
  const functions = Array.from({length:6}, (_,i) => {
    const entry = 0x80010000 + 128*i;
    return {entry,ranges:[[entry,entry+64]],hash:'1'.repeat(16),sha256:String(i).repeat(64)};
  });
  const owners = [4,0,2].map((index,i) => {
    const {entry} = functions[index];
    const lengths = [[2,1,1],[9,4],[4,2]][i];
    const entries = i ? [entry,entry+4*lengths[0]] : [entry,entry+12,entry+8];
    return {entry,entries,lengths,digest:'a'.repeat(64)};
  });
  return {image:{functions,id:'fixture'},config:{recipe:'f'.repeat(64),owners,edges:[{block:0,target:1}]}};
}

test('parent placements preserve ordered pairs and the same original inventory', async () => {
  let inventory;
  const {config,image} = fixture();
  const groups = [[0,1],[2,3],[4,5]], before = structuredClone(image);
  for (const [grouped,triple,expected] of [
    [false,false,groups],
    [true,false,[[1],[3],[4,5],[0,2]]],
    [true,true,[[1],[3],[5],[4,0,2]]]
  ]) {
    const units = structuredClone(groups);
    const plan = groupPlan(config,grouped,false,false,{triple});
    plan.group(image,units);
    assert.deepEqual(units,expected);
    assert.deepEqual(image,before);
    const report = await plan.report();
    inventory ??= report.inventory;
    assert.deepEqual(report,{inventory,grouped,recipe:config.recipe});
    for (const owner of config.owners)
      assert.equal(plan.member(owner.entry),image.functions.find(f => f.entry === owner.entry));
  }
});

test('reject shared original ownership and invalid transfer recipes before moving members', () => {
  for (const [grouped,triple] of [[false,false],[true,false],[true,true]]) {
    const options = {triple};
    for (const groups of [
      [[0,1,2],[3,4,5]],[[0,4,5],[2,3]],[[2,3,4],[0,1]],[[0],[1,2],[3]]
    ]) {
      const {config,image} = fixture(), before = structuredClone(groups);
      assert.throws(() => groupPlan(config,grouped,false,false,options).group(image,groups));
      assert.deepEqual(groups,before);
    }
    for (const change of [
      c => c.edges.pop(), c => c.edges[0].target = 2, c => c.edges[0].originalLocal = true,
      c => c.edges[0].block = 1, c => c.owners[2].lengths[0]++,
      c => c.owners[0].entries.pop(), c => c.owners[1].entries[1] -= 4
    ]) {
      const {config} = fixture();
      change(config);
      assert.throws(() => groupPlan(config,grouped,false,false,options));
    }
  }
});

test('pair-only Rust and parent insertion cannot run under the C++ control switch', () => {
  const {config} = fixture();
  for (const [pass,control] of [
    ['parentOriginal',false],['parentJoint',false],['parentTriple',false],
    ['parentLive',true],['parentInline',true],['callLive',false]
  ]) assert.throws(() => parentCompiler(null,null,null,config,pass,control),/experiment/);
});
