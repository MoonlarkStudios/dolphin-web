// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {joinGroups} from './rust-regions/register-join.js';
import {registerDifference,registerModes,runProbe} from './rust-regions/register-routes.mjs';
import {directWorkerPath,rustRoutes} from './rust-regions/routes.mjs';

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const inputs = [[optimizer,pinned+'aot-optimizer.js'],[translator,pinned+'aot-orchestrator.js']];

test('private register routes capture live source and lower once after claiming', {
  skip:!existsSync(inputs[0][1])
}, () => {
  for (const invalid of [undefined,['scalar'],'timing','short',''])
    assert.throws(() => rustRoutes(new Map(inputs),'placementRun',invalid),/mode/);
  for (const mode of registerModes) {
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,'placementRun',mode);
    const a = rewrite(optimizer), b = rewrite(translator);
    const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
    const call = 'this.assemble(globalThis.registerRunStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
    assert.equal(a.split(call).length,2);
    assert.ok(a.indexOf(call) > claim && claim > 0);
    assert.equal(b.split('registerRunStudy.capture(m, f, result)').length,2);
    assert.ok(b.includes('placementStudy.continuation('));
    assert.equal(routes.has('/player/marker.js'),runProbe(mode));
    assert.equal(a.includes('instrumentSites'),runProbe(mode));
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    assert.equal(rewrite('/player/devices/aot-region-module.js','original'),'original');
    assert.ok(!a.includes('gatherStudy') && !a.includes('dispatchStudy'));
    for (const input of [a,b])
      execFileSync(process.execPath,['--input-type=module','--check'],{input});
  }
});

const entries = Array.from({length:6},(_,i) => 0x80000040+4*i);
const [a,b,c,d,e] = entries;
const image = {functions:entries.map(entry => ({entry}))};
const primary = new Map(entries.map((pc,i) => [pc,23-i]));
const members = new Map(entries.map((pc,i) => [primary.get(pc),i]));

test('joining preserves frozen member order and untouched neighbors before unit scheduling', () => {
  const recipe = [[e,c],[a,b]], join = joinGroups(recipe);
  recipe[0].reverse();
  join.group(image,[[3]],members,primary);
  assert.throws(join.verify);
  const groups = [[3],[0,1],[5],[4,2]];
  join.group(image,groups,members,primary);
  assert.deepEqual(groups,[[3],[4,2,0,1],[5]]);
  join.verify();
  assert.throws(() => join.group(image,groups,members,primary));
});

test('refuse incomplete, ambiguous, reordered, oversized and ineligible joins without mutating groups', () => {
  for (const rows of [[],[[a,b],[b,e]],[[a,b],[e]],[[a,b],[d,e+1]],[[a,b],entries.concat(Array(19).fill(c))]])
    assert.throws(() => joinGroups(rows));
  const valid = [[a,b],[c,d]];
  const blocked = new Map(members);
  blocked.delete(primary.get(b));
  for (const [groups,eligible] of [[[[0,1],[2,3]],blocked],[[[1,0],[2,3]],members],
    [[[0,1,4],[2,3]],members],[[[0,1]],members],[[[0,1,2,3]],members]]) {
    const before = structuredClone(groups), join = joinGroups(valid);
    assert.throws(() => join.group(image,groups,eligible,primary));
    assert.deepEqual(groups,before);
    assert.throws(join.verify);
  }
});

test('register counter windows require exactly eight monotone safe counts', () => {
  const before = Array(8).fill(3), after = before.with(7,9);
  assert.deepEqual(registerDifference(before,after),Array(8).fill(0).with(7,6));
  for (const invalid of [[],new Array(8),after.with(1,2),after.with(3,Infinity),
    after.with(4,3.5),after.with(0,2**53)]) assert.throws(() => registerDifference(before,invalid));
});
