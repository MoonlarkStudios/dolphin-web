// SPDX-License-Identifier: GPL-2.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {pictureStacks,validateStacks} from './qualification/romd/picture-stacks.mjs';

function collect() {
  const symbols = new Map([[1,'CachedInterpreter::Run()'],[2,'CachedInterpreter::ExecuteOneBlock(bool)'],
    [3,'CachedInterpreter::Jit(unsigned int)']]);
  const node = (id,children = [],scriptId = 'core',fn = 'wasm-function['+id+']') => ({id,children,
    callFrame:{scriptId,functionName:fn,url:'private'}});
  const nodes = [node(1,[2]),node(2,[3,4]),node(3,[5]),node(4,[],'generated','wasm-function[3]'),
    node(5,[],'core','wasm-function[3]'),node(6,[1,7],'0','(root)'),node(7,[],'0','(idle)')];
  const input = {symbols,scriptId:'core',profile:{nodes,startTime:0,endTime:8000,
    samples:[3,4,7,3,4,3,5,7],timeDeltas:[1050,550,200,1200,50,150,100,1300]}};
  return pictureStacks(input,1000,1100,{ms:2,endMs:4});
}

test('picture samples exclude uncertain edges and distinguish generated indices from the linked core',() => {
  const stacks = collect();
  assert.equal(stacks.preceding.total,2);
  assert.equal(stacks.preceding.idle,1);
  assert.equal(stacks.preceding.groups.generated,1);
  assert.deepEqual(stacks.preceding.leaves,[]);
  assert.equal(stacks.gap.total,3);
  assert.equal(stacks.gap.groups.jit,2);
  assert.deepEqual(stacks.gap.leaves,[[3,2]]);
  assert.deepEqual(stacks.gap.frames,[[1,2],[2,2],[3,2]]);
  assert.doesNotMatch(JSON.stringify(stacks),/wasm-function|private|core/);
  validateStacks({stacks,ms:2,endMs:4,version:3});
});

test('picture evidence rejects mixed intervals, extra categories and impossible leaf counts',() => {
  for (const change of [
    s => ++s.gap.total,s => s.preceding.groups.private = 0,s => s.resetUs = 2000,
    s => s.gap.leaves.push([3,1]),s => s.gap.leaves.push([2,2])
  ]) {
    const stacks = collect();
    change(stacks);
    assert.throws(() => validateStacks({stacks,ms:2,endMs:4,version:3}));
  }
});
