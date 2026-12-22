// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {regionCosts, replayRegion} from './desktop/machine/region-code.mjs';

const pair = {total:50, native:{ticks:80}, perTick:0.25};
const ops = [0x80640000, 0x41820008, 0x38630001, 0x4e800020].map((word,i) => [64+4*i,word]);
const body = {name:'r00000040_f00000040', entry:64, entries:[64,72], ops};
const row = {browser:5, rank:1, body};
const block = (ops, near, far = 0) => ({pc:ops[0][0], ops, near:{samples:near}, far:{samples:far}});
const first = block(ops.slice(0,2), 3), second = block(ops.slice(2), 4, 1);
const joined = block(ops, 8);

test('selected cost includes near and far samples and total preserves all thread ticks', () => {
  for (const [kind, matches] of [['joined',[joined]], ['separate',[first,second]]]) {
    const result = regionCosts(pair, row, matches);
    assert.deepEqual(result, {kind, estimatedThreadShare:0.1, cpuMsPerGuestSecond:{
      selected:{browser:5, native:2, difference:3}, total:{browser:50, native:20, difference:30}
    }});
  }
});

test('replacement costs use its own rank-independent browser CPU and the matched native cost', () => {
  const replacement = {...row, rank:4, browser:1};
  const current = regionCosts({...pair, total:40}, replacement, [joined]);
  assert.equal(current.estimatedThreadShare, 0.025);
  assert.equal(current.cpuMsPerGuestSecond.selected.difference, -1);
  assert.equal(current.cpuMsPerGuestSecond.total.difference, 20);
  const changed = structuredClone(replacement);
  changed.body.ops[2][1]++;
  assert.throws(() => regionCosts(pair, changed, [joined]));
  assert.throws(() => regionCosts(pair, changed, [first, second]));
});

test('refuses incomplete matches and missing evidence before any replay', async () => {
  for (const invalid of [[], [second,first], [first], [first,first], [joined,first,second],
    [block(ops,0)], [block(ops,81)], [block(ops,NaN)]])
    assert.throws(() => regionCosts(pair, row, invalid));
  for (const total of [0, 4, Infinity]) assert.throws(() => regionCosts({...pair, total}, row, [joined]));
  await assert.rejects(replayRegion(pair, row, [joined], 'unused'), /retained region/);
});
