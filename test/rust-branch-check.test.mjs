// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import {branchCheck,checkBranchRecipe,observeBranches} from './rust-regions/branch-check.js';
import {groupPlan} from './rust-regions/call-groups.js';

const start = 0x80004000;
const owners = [start,start+256,start-256].map((entry,i) => ({
  entry, entries:i ? [entry] : [entry,entry+4], lengths:i ? [3] : [1,1], digest:'e'.repeat(64)
}));
const recipe = '9'.repeat(64);
const edges = [{block:0,target:1},{block:1,target:2,originalLocal:true}];
const config = {owners,recipe,edges};
const ops = [[start,0x48000101],[start+4,0x4bfffefd]];
const f = {entry:start,code:Uint8Array.of(16)};
const record = (check,i,stub) =>
  check.resolved(f,{offset:1,kind:'call',targetPc:owners[i].entry},stub);

test('match both signed branches and require real resolution for every selected target', () => {
  for (const [joint,solo,n] of [[false,false,1],[true,false,2],[false,true,0]]) {
    const check = branchCheck(config,joint,solo);
    record(check,1,!joint);
    assert.throws(() => check.report(ops));
    record(check,2,solo);
    assert.deepEqual(check.report(ops),{edges:2,local:n,others:0,otherLocal:0});
    assert.throws(() => check.report(ops.with(1,[start+4,0x4bfffeff])));
    assert.throws(() => record(check,1,joint));
    record(check,2,solo);
    assert.throws(() => check.report(ops));
  }
});

test('branch groups preserve overlapping analyzer occurrences and separate source members', () => {
  const functions = owners.map(({entry}) => ({entry,ranges:[[entry,entry+16]],
    hash:'7'.repeat(16),sha256:'5'.repeat(64)}));
  const input = structuredClone(config);
  input.owners[0].lengths = [2,1];
  const groups = [[2,0],[1]];
  groupPlan(input,true).group({id:'test',functions},groups);
  assert.deepEqual(groups,[[0,1,2]]);
  for (const bad of [[],edges.slice(0,1),[...edges,edges[0]],edges.with(0,{block:2,target:1}),
    edges.with(0,{block:0,target:0}),edges.with(0,{block:0,target:1,originalLocal:true})])
    assert.throws(() => checkBranchRecipe({owners,edges:bad}));
});

test('the test assembler observes target selection without changing output bytes',async t => {
  const file = new URL('../libretro-build/host-regions/devices/aot-region-module.js',import.meta.url);
  if (!existsSync(file)) return t.skip('requires linked host');
  const source = readFileSync(file,'utf8');
  assert.throws(() => observeBranches(source+source));
  const seen = [];
  const module = observeBranches(source).replace('globalThis.rustBlocks.resolved(f, r, index === STUB);',
    'observations.push(index === STUB);') + '\nexport const observations = [];';
  const original = await import(file);
  const checked = await import('data:text/javascript;base64,'+Buffer.from(module).toString('base64'));
  const options = {helpers:{},pcOffset:0,memoryPages:1,sharedMemory:false,chain:true};
  for (const targetPc of [start+4,start+256]) {
    const fragments = [{entry:start,entries:[start,start+4],layout:0x225b3795,
      code:Uint8Array.of(0,32,0,16,128,128,128,128,0,11),relocs:[{kind:'call',targetPc,offset:4}]}];
    const a = original.assembleRegion(fragments,options);
    const b = checked.assembleRegion(fragments,options);
    assert.deepEqual(b.bytes,a.bytes);
    seen.push(...checked.observations.splice(0));
  }
  assert.deepEqual(seen,[false,true]);
});

test('reconcile unselected occurrences without claiming another reached site', () => {
  const input = structuredClone(config);
  input.owners[0].lengths.push(1);
  input.owners[0].entries.push(start+8);
  const check = branchCheck(input,true,false);
  const words = [...ops,[start+8,0x480000f9]];
  record(check,1,false);
  record(check,2,false);
  assert.throws(() => check.report(words));
  record(check,1,false);
  assert.deepEqual(check.report(words),{edges:2,local:2,others:1,otherLocal:1});
});
