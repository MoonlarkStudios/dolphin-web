// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {multiEntryScreen, recoverBlocks} from './desktop/machine/multi-entry.mjs';

const op = (code, ra = 0, rt = 0) => code * 2**26 + (ra << 16) + (rt << 21);
const lwz = op(32, 2, 3), stw = op(36, 2, 2), addi = op(14), branch = op(18);
const lfs = op(48), stfs = op(52), psq = op(56);
const scalarMath = op(59) + 2*25, pairedMath = op(4) + 2*14;
const words = [lwz, stw, lwz, stw];
const run = (start, ...words) => words.map((w, i) => [start + 4*i, w]);
const body = (entries, ops, ms = 1) =>
  ({entry:entries[0], entries, ops, ms, name:'private-marker'});
const pair = (first, second = [branch], ms) =>
  body([4, 128], [...run(4, ...first), ...run(128, ...second)], ms);

test('discovery order pins contiguous cuts, backward starts and shared suffixes', () => {
  const row = body([4, 8, 24, 12], [
    ...run(4, addi, lwz, stw, branch), ...run(24, addi), ...run(12, stw, branch)
  ]);
  assert.deepEqual(recoverBlocks(row), {
    blocks:[[addi], [lwz, stw, branch], [addi], [stw, branch]], overlap:true
  });
  // The first block includes a later entry, but the break forces that
  // entry to refer to its second occurrence.
  const repeated = body([4, 8], [...run(4, addi, ...words), ...run(8, ...words)], 7);
  assert.deepEqual(recoverBlocks(repeated).blocks, [[addi, ...words], words]);
  const result = multiEntryScreen([repeated], 20);
  assert.deepEqual(result.overlap, {owners:1, percent:35});
  assert.deepEqual(result.families.sameBaseWords, result.overlap);
});

test('unproven boundaries or mismatching source never supply a family', () => {
  const base = pair(words);
  for (const invalid of [
    {...base, entry:128}, {...base, entries:[4,4]}, {...base, entries:[4,12,8,128]},
    {...base, entries:[4,20,24,128]}, {...base, entries:[4,8,12,20]},
    {...base, ops:null}, {...base, ops:[...base.ops, [132, -1]]},
    {...base, ops:[...base.ops, [133, branch]]}, {...base, ops:base.ops.slice(1)},
    pair([branch, lwz]), pair([op(16), lwz]), pair([op(19) + 2*528, lwz]),
    body([4,8], [...run(4, lwz, stw), ...run(8, addi)]),
    body([4,8], [...run(4, lwz, stw), ...run(8, stw), ...run(8, stw)]),
    body([4,8], run(4, lwz)), body([4,8], run(4, lwz, ...Array(265).fill(stw))),
    body(Array.from({length:65}, (_,i) => 4+4*i), run(4, ...Array(65).fill(lwz)))
  ]) assert.equal(recoverBlocks(invalid), null);
  assert.equal(recoverBlocks(body([4,8], run(4, lwz, ...Array(264).fill(stw)))).blocks[1].length, 264);
  const failed = multiEntryScreen([{...base, entries:[4,4]}], 4);
  assert.deepEqual(failed.rejected, {owners:1, percent:25});
  assert.equal(failed.families.words.owners, 0);
});

test('exclusive classes partition verified owners and screens overlap without double counting', () => {
  const scalar = [lfs, stfs, scalarMath, lfs, stfs];
  const paired = [psq, op(60), pairedMath, psq, op(60)];
  const result = multiEntryScreen([
    pair(words, words, 5), pair(scalar, words, 7), pair(scalar, paired, 8),
    pair([branch]), body([4], run(4, ...words)), body([4,8], null)
  ], 40);
  assert.deepEqual(result.all, {owners:3, percent:50});
  assert.deepEqual(result.exclusive, {
    paired:{owners:1, percent:20}, scalar:{owners:1, percent:17.5}, integer:{owners:1, percent:12.5}
  });
  assert.deepEqual(result.families, {
    words:{owners:2, percent:30}, sameBaseWords:{owners:2, percent:30},
    scalarSingle:{owners:2, percent:37.5}, pairedSingle:{owners:1, percent:20}
  });
  assert.ok(!JSON.stringify(result).includes('private-marker'));
  assert.throws(() => multiEntryScreen([], 0));
});

test('no combining across block boundaries, base changes, updates or different PSQ modes', () => {
  for (const sample of [pair([lwz,stw], [lwz,stw]), pair([lwz,stw,addi,lwz,stw]),
    ...[op(32,2,2), op(32,0,2), op(33,2,3), op(36,1,2)].map(w => pair([lwz,w,lwz,stw]))])
    assert.equal(multiEntryScreen([sample], 1).families.sameBaseWords.owners, 0);
  for (const sample of [pair([lfs,lfs,lfs,lfs], [scalarMath]),
    pair([psq,psq,psq,psq], [pairedMath]),
    ...[psq | 0x8000, psq | 0x1000, op(57), op(61)].map(w => pair([psq,psq,psq,w,pairedMath]))]) {
    const {families} = multiEntryScreen([sample], 1);
    assert.equal(families.scalarSingle.owners + families.pairedSingle.owners, 0);
  }
});
