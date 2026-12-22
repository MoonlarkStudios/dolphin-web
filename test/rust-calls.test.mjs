// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callCounters, callSites, callTargets} from './rust-regions/call-sites.js';
import {checkCensus} from './rust-regions/census.js';
import {trials} from './rust-regions/gameplay.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

function group() {
  const caller = {entry:4, entries:[4], code:new Uint8Array(64), relocs:[
    {kind:'jump', offset:11, targetPc:16}, {kind:'call', offset:21, targetPc:16}
  ]};
  caller.code.set([0x20, 2, 0x0f], 1);
  caller.code[10] = 0x12;
  caller.code[20] = 0x10;
  caller.code.set([0x20, 0x41, 0x41, 0x41, 0x20, 0x41], 30);
  const callee = {entry:12, entries:[12,16], code:new Uint8Array(1024), relocs:[{kind:'dispatch'}]};
  return [caller, callee];
}

const records = [[1,0], [2,1], [3,2], [10,5], [20,6], [30,7], [31,8], [32,9], [33,10], [34,3], [35,4]];
function sample(fragments, pairs = records) {
  const calls = callSites(fragments[0], callTargets(fragments));
  const bins = pairs.map(([at, bin]) => callCounters[calls.classify(at, bin)]);
  calls.complete();
  return bins;
}

test('calls resolve claimed interior entries, small bodies and stubs independently of fragment order', () => {
  const [f, g] = group();
  const before = structuredClone([f,g]);
  const simple = ['activations','marked','fpRejected','capped','small','propagated','mismatched',
    'smallResumed','redispatched','missed','returned'];
  assert.deepEqual(sample([f,g]), simple);
  assert.deepEqual([f,g], before);
  assert.deepEqual(sample([f]), simple.with(4, 'stub').with(7, 'stubResumed'));
  assert.deepEqual(sample([f,g], records.filter(([,bin]) => bin !== 2 && bin !== 10)),
    simple.filter(name => name !== 'fpRejected' && name !== 'redispatched'));
  const ordinary = simple.with(4, 'invoked').with(7, 'resumed');
  assert.deepEqual(sample([f, {...g, code:new Uint8Array(1025)}]), ordinary);
  for (const kind of ['heap','import','jump','call'])
    assert.deepEqual(sample([f, {...g, relocs:[{kind}]}]), ordinary);
  assert.deepEqual(callTargets([g,f]), callTargets([f,g]));
});

test('ambiguous owners, missing relocation pairs and out-of-order call outcomes invalidate evidence', () => {
  const [f, g] = group();
  assert.throws(() => sample([f,g,g]), /ownership/);
  for (const entry of [6, -4, 2 ** 32, NaN])
    assert.throws(() => sample([f, {...g, entries:[12, entry]}]), /ownership/);
  for (const mutate of [
    c => c.relocs.pop(), c => c.relocs.shift(), c => c.relocs[0].targetPc += 4,
    c => c.relocs.push({...c.relocs[1]}), c => c.relocs.push({...c.relocs[1], offset:27}),
    c => c.relocs[1].offset = 61, c => c.code[20] = 0x12
  ]) {
    const bad = structuredClone(f);
    mutate(bad);
    assert.throws(() => sample([bad,g]), /call/);
  }
  for (const bin of [0,1,3,4,5,6,7,8,9])
    assert.throws(() => sample([f,g], records.filter(([,b]) => b !== bin)), /call/);
  assert.throws(() => sample([f,g], records.with(7, [32,13])), /call/);
  assert.throws(() => sample([f,g], [...records, [10,5]]), /call/);
});

test('calls require complete static outcomes, separate live counters and a diagnostic control', () => {
  const sites = Object.fromEntries(callCounters.map(name => [name, 1]));
  Object.assign(sites, {capped:3, propagated:3, mismatched:3});
  const stats = {mode:'hits', pass:'calls', fragments:2, inspected:1, inputBytes:900, inspectedBytes:750,
    sites, inserted:21, callRelocations:4};
  const row = {rustHits:1, rustCensus:{...sites, capped:0, fpRejected:0}, preparation:{prepared:{rust:stats}}};
  assert.deepEqual(trials('8-11','calls'), trials('8-11','census'));
  assert.throws(() => rustRoutes(new Map(), 'timing', 'calls'), /pass/);
  checkCensus(row, 'calls');
  for (const change of [{marked:0}, {small:0, invoked:0, stub:0}, {stubResumed:-1}, {returned:NaN}])
    assert.throws(() => checkCensus({...row, rustCensus:{...row.rustCensus, ...change}}, 'calls'));
  for (const change of [{missed:2}, {returned:0}, {capped:1}, {mismatched:4}, {fpRejected:2},
    {smallResumed:0}, {stubResumed:0}, {redispatched:4}]) {
    stats.sites = {...sites, ...change};
    stats.inserted = Object.values(stats.sites).reduce((sum, n) => sum + n, 0);
    assert.throws(() => checkCensus(row, 'calls'), /call census/);
  }
  Object.assign(stats, {sites, inserted:21, callRelocations:2});
  assert.throws(() => checkCensus(row, 'calls'), /call census/);
});
