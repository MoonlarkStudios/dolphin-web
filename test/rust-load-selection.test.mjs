// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {loadSelection,selectLoads} from './desktop/machine/load-selection.mjs';

const digest = 'd'.repeat(64);
const hex = pc => pc.toString(16).padStart(8,'0');
const words = [0x80670000,0x80870008,0x80a7fffc,0x4e800020];

// Synthetic records at the boundary after placementBlocks. Keep a cold
// first owner and select a secondary label in one of the two hot owners.
function fixture() {
  const bodies = [], rows = [], samples = [];
  const module = {inner:2,bodies:new Map([[1,{}],[2,{}],[3,{}]]),names:new Map([[2,'r00001000_inner']])};
  for (const [id,n] of [10,9,8,7,6,5,4,3,2,1,0].entries()) {
    const entry = 0x1000+128*n;
    const entries = [entry,entry+32];
    const name = 'r'+hex(id ? 0x1000 : entry)+'_f'+hex(entry);
    const ops = entries.flatMap(pc => words.map((w,i) => [pc+4*i,w]));
    bodies.push({entries,name,ops,lengths:[4,4],bytes:100});
    if (!id) continue;
    module.names.set(id+3,name);
    module.bodies.set(id+3,{code:new Uint8Array(100)});
    if (id === 2 || id === 6 || id === 9) {
      samples.push({id,index:id+3,...(id === 2 ? {digest} : {})});
      rows.push({id,ordinal:id === 6 ? 1 : 0,words:[...words],matched:true,
        visits:id === 6 ? 11_000_000 : id === 2 ? 10_000_000 : 9_999_999,
        routed:10*id,percent:id/10});
    }
  }
  module.entries = Uint32Array.from(bodies.slice(1).flatMap(b => b.entries).sort((a,b) => a-b));
  const span = {start:0,length:3,accesses:3,loads:3,adjacent:3};
  return {bodies,rows,samples,module,span,
    run:() => selectLoads(rows,bodies,samples,() => [span],d => d === digest && module)};
}

test('keeps full assembly order and exact occurrence, ranking only by prior visits',() => {
  const {bodies,run} = fixture();
  const {group,targets} = run();
  assert.deepEqual(group,bodies.slice(1).map((body,i) => ({...body,id:i+1})));
  assert.deepEqual(targets,[
    {owner:bodies[6].entries[0],pc:bodies[6].entries[1],visits:11_000_000,routed:60,percent:0.6},
    {owner:bodies[2].entries[0],pc:bodies[2].entries[0],visits:10_000_000,routed:20,percent:0.2}
  ]);
});

test('requires exactly two qualified owners and complete leading three-load spans',() => {
  for (const change of [
    f => f.rows[0].matched = false,
    f => f.rows[0].visits--,
    f => f.rows[2].visits++,
    f => f.rows[0].id = f.rows[1].id,
    f => f.span.start++,
    f => f.span.length++,
    f => f.span.loads--,
    f => f.span.adjacent--,
    f => f.rows[1].words[2]++,
    f => f.bodies[6].lengths[0]--,
    f => f.bodies[6].ops[4][0] += 4,
    f => f.bodies[6].name = f.bodies[0].name
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.run,/Inconsistent load selection/);
  }
});

test('requires one retained module proving all ten owners, sizes, indices and entries',() => {
  for (const change of [
    f => delete f.samples[0].digest,
    f => f.samples[1].digest = 'a'.repeat(64),
    f => f.samples[1].index++,
    f => f.module.entries[0] += 4,
    f => f.module.names.set(4,'changed'),
    f => f.module.bodies.get(13).code = new Uint8Array(99),
    f => f.module.bodies.delete(3),
    f => f.bodies[7].ops = null,
    f => f.bodies.pop(),
    f => f.bodies.push(f.bodies[1]),
    f => f.bodies.splice(5,0,f.bodies[0])
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.run,/Inconsistent load selection/);
  }
});

test('file errors do not expose private paths',() => {
  assert.throws(() => loadSelection(['private-missing-dir','unused','unused']),
    {message:'Could not verify scene D load selection'});
});
