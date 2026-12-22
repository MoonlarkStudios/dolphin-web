// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkActive, matchPlan} from './desktop/machine/active-blocks.mjs';

function evidence() {
  const entry = 0x80000100, entries = [entry, entry + 8];
  const ops = [0x80640000, 0x90640004, 0x80640008, 0x9064000c, 0x4e800020]
    .map((w,i) => [entry + 4*i, w]);
  const source = {name:'r80000100_f80000100', entries, ops:[...ops, ...ops.slice(2)]};
  const probe = {...source, lengths:[5,3], hits:[7,0], activations:8, early:1, misses:0};
  const receipt = {mode:'hits', pass:'multi', bodies:1, blocks:2};
  return {control:{...source, entry, ms:10}, probe, receipt};
}

test('original CPU owner joins a probe with matching shared suffix boundaries', () => {
  const {control, probe, receipt} = evidence();
  const read = (change = {}, meta = {}, n = 7) => checkActive([control], 50,
    {version:1, bodies:[{...probe, ...change}]}, {...receipt, ...meta}, n);
  const report = read();
  assert.equal(report.early, 1);
  assert.equal(report.blocks, 2);
  assert.equal(report.reached, 1);
  assert.deepEqual(report.families.sameBaseWords.only, {owners:1, percent:20});
  for (const change of [{lengths:[4,4]}, {lengths:[5]}, {lengths:null}, {early:-1}, {early:0.1}])
    assert.throws(() => read(change));
  for (const invalid of [{blocks:1}, {bodies:2}, {pass:'paired'}, {mode:'timing'}])
    assert.throws(() => read({}, invalid));
  assert.throws(() => read({}, {}, 6));
  assert.throws(() => read({hits:[0,0]}, {}, 0));
});

test('reconciliation enforces the same replay, plan and original compiler across launches', () => {
  const input = {scene:'D', inputs:'test', cpus:'8-11', siblings:[[8],[9],[10],[11]],
    result:{browser:'test', guest:{fields:1440, periods:[{ticks:1234}], polls:30, fused:true},
      preparation:{prepared:{planDigest:'a'.repeat(64), codeBytes:100,
        regionCompiler:{version:0x72c00025, mask:0x48270000, layout:0x225b3795},
        entries:2, total:1, compiled:1, modules:1, deferred:0}}}};
  const a = {...input, host:'browser'};
  const b = structuredClone({...input, host:'multi'});
  b.result.preparation.prepared.codeBytes = 110;
  matchPlan(a, b);
  for (const change of [
    r => r.host = 'paired', r => r.cpus = '4-7', r => r.inputs = 'other',
    r => r.result.guest.polls++, r => r.result.browser = 'other', r => r.siblings.pop(),
    r => r.result.preparation.prepared.modules++, r => r.result.preparation.prepared.codeBytes = 100,
    r => r.result.preparation.prepared.planDigest = 'b'.repeat(64),
    r => r.result.preparation.prepared.regionCompiler.mask++
  ]) {
    const invalid = structuredClone(b);
    change(invalid);
    assert.throws(() => matchPlan(a, invalid));
  }
});
