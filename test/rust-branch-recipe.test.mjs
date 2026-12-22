// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {linkedTarget, selectBranches} from './desktop/machine/branch-recipe.mjs';

const base = 0x80001000;
const ret = 0x4e800020;
const bl = offset => (0x48000001 | (offset & 0x03fffffc)) >>> 0;

function fixture(targets = [base-4, base+128, base-4]) {
  const entries = targets.map((_, i) => base+4*i);
  const caller = {name:'caller', entry:base, entries, ms:1, digest:'a',
    ops:entries.map((pc,i) => [pc, bl(targets[i]-pc)])};
  const local = base+128;
  const bodies = [caller, ...Array.from(new Set(targets), (entry, i) => ({
    name:'target'+i, entry, entries:[entry], ms:1,
    digest:entry === local ? 'a' : 'external'+i, ops:[[entry,ret]]
  }))];
  const rows = bodies.map(body => ({
    body, contains:pc => bodies.some(b => b.digest === body.digest && b.entries.includes(pc)),
    sites:{blocks:body === caller ? targets.map(pc => pc === local ?
      {guestCall:1,localCall:true} : {guestCall:1,exitCall:true}) : [{}]}
  }));
  const probe = {name:caller.name, entries, hits:entries.map(() => 7)};
  const counters = new Map([[caller.name,probe]]);
  return {caller, bodies, rows, probe, run:keep => selectBranches(bodies, rows, counters, 1, keep)};
}

test('LI sign, AA, wrapping, LK and primary opcode', () => {
  assert.equal(linkedTarget(bl(-4), base), base-4);
  assert.equal(linkedTarget(bl(-0x02000000), base), base-0x02000000);
  assert.equal(linkedTarget(bl(4), 0xfffffffc), 0);
  assert.equal(linkedTarget(bl(-4) | 2, base), 0xfffffffc);
  assert.equal(linkedTarget(bl(8) | 2, base), 8);
  assert.equal(linkedTarget(bl(4) & ~1, base), null);
  assert.equal(linkedTarget(0x42000001, base), null);
});

test('placement keeps unique original owners and marks only requested local links', () => {
  const {run, caller} = fixture();
  const {owners, edges} = run();
  assert.deepEqual(edges, [{block:0,target:1}, {block:2,target:1}]);
  assert.equal(owners.length, 2);
  assert.deepEqual(owners[0].lengths, [1,1,1]);
  assert.equal(owners[0].digest, createHash('sha256').update(JSON.stringify(caller.ops)).digest('hex'));
  const all = run(true);
  assert.equal(all.owners.length, 3);
  assert.deepEqual(all.edges, [edges[0], {block:1,target:2,originalLocal:true}, edges[1]]);
});

test('shared suffixes are preserved in the source digest and lengths', () => {
  const {caller, run} = fixture([base-4,base-4]);
  caller.ops[0][1] = 0x60000000;
  caller.ops.push([...caller.ops[1]]);
  const {owners} = run();
  assert.deepEqual(owners[0].lengths, [2,1]);
  assert.equal(owners[0].digest, createHash('sha256').update(JSON.stringify(caller.ops)).digest('hex'));
});

test('cold sites are ignored, but at least one reached external site is required', () => {
  const {run, probe, rows} = fixture();
  rows[0].sites.blocks[2] = {};
  probe.hits[2] = 0;
  assert.equal(run().edges.length, 1);
  assert.throws(() => fixture([base+128, base+128]).run(true), /No reached/);
});

test('missing bodies, aliases, ownership and route disagreement fail closed', () => {
  const cases = [
    ({bodies}) => bodies.splice(1,1),
    ({bodies}) => bodies.push({...bodies[1]}),
    ({bodies}) => bodies[1].entries.unshift(base-8),
    ({bodies}) => bodies[1].ops[0][0] -= 4,
    ({bodies}) => bodies[1].digest = undefined,
    ({bodies}) => bodies[1].ms = 0,
    ({rows}) => rows[0].sites.blocks[0].guestCall = 2,
    ({rows}) => rows[0].sites.blocks[0].localCall = true,
    ({rows}) => rows[1].contains = () => false,
    ({rows}) => rows[0].contains = () => true,
    ({probe}) => probe.hits[0] = 0
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    assert.throws(() => f.run(), /placement|linked branch/);
  }
  assert.throws(() => fixture([4,8,12,16,20].map(n => base-n)).run(), /placement target/);
});
