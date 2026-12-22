// SPDX-License-Identifier: GPL-2.0-or-later
// Compare four linked variants with the interpreter. The marked copy
// distinguishes a cold successor from a genuine two-block execution.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {expressionBinder} from './expressions.js';
import {editSites} from './live-blocks.js';

export async function checkExpressionPaths({core, pc, asm, identity, regionHash, translate,
    claimEntries, cppRegion, state, run, final, census, analysis}) {
  const options = {identity, regionHash, batch:true, source:true, verify:true,
    readWords:(at, n) => readWords(core, at, n)};
  const baseline = expressionBinder(census, analysis, options);
  const paired = expressionBinder(census, analysis, {...options, paths:true});
  const counter = core.module._malloc(16) >>> 0;
  assert.ok(counter && counter % 8 === 0);
  const original = state.slice();
  let programs = 0, taken = 0;
  const equal = 0x20000000;
  const snapshot = () => new BigUint64Array(core.module.HEAPU8.buffer, counter, 2);

  async function prepare(words, target) {
    const job = await translate(words);
    const [owner] = claimEntries([job.fragment]);
    const ordinary = baseline(job, words)(owner);
    const result = paired(job, words)(owner);
    assert.deepEqual(result.edits.map(e => e.pc), ordinary.edits.map(e => e.pc));
    const hot = result.edits.filter(e => e.inline !== undefined);
    if (!target) {
      assert.deepEqual(result, ordinary);
      return;
    }
    assert.equal(hot.length, 1);
    assert.equal(hot[0].pc, pc);
    assert.ok(target.includes(hot[0].successor));
    const marked = instrumentSites({...result.fragment, sites:editSites(result.edits, counter)});
    const handles = [owner, ordinary.fragment, result.fragment, marked].map(f => cppRegion(f));
    ++programs;
    return (entry, steps, budget, cr, end, visits, next, {so = false, status, repeats = 1} = {}) => {
      snapshot().fill(0n);
      run(handles, entry, steps, budget, cr, end, so, status);
      const hit = next === hot[0].successor ? repeats : 0;
      assert.deepEqual(Array.from(snapshot(), Number), [visits - hit, hit]);
      taken += hit;
    };
  }

  // Only the terminal FP block remains in C++. The conditional at A
  // can leave the fragment and must publish all dirty registers first.
  const fpExit = address => [0xfc22182a, asm.b(address + 4, final)];
  try {
    const other = pc - 32;
    for (const r of [1, 3, 19, 31]) {
      for (const count of [1, 3, 7]) {
        const next = pc + 12, length = count + 1, fp = next + 4 * length;
        const ops = Array.from({length:count}, (_, i) => asm.addi(r, r, i ? -1 : 7));
        const check = await prepare([asm.addi(0, r, -9), asm.addi(r, r, 1),
          asm.beq(pc + 8, other), ...ops, asm.b(fp - 4, fp), ...fpExit(fp)], [next]);
        state[r] = 0xffffffff;
        check(pc, 3, 3, equal, other, 1);
        check(pc, 3, 40, equal, other, 1);
        check(pc, 3, 2, 0, next, 1);
        check(pc, 3, 3, 0, next, 1);
        check(pc, 3 + length, 4, 0, fp, 2, next);
        check(pc, 3 + length, 3 + length, 0, fp, 2, next);
        check(pc, 5 + length, 4 + length, 0, final, 2, next);
        check(next, length, 1, equal, fp, 1);
        check(next, length + 2, length + 1, 0, final, 1);
        check(pc, 0, 12, 0, pc, 0, undefined, {so:true});
        check(pc, 5 + length, -0x80000000, 0, final, 2, next);
        state[37] = 0x32;
        check(pc, 3 + length, 40, 0, fp, 2, next, {status:1});
        state[37] = original[37];
      }
    }
    state.set(original);
    // A jump, new destinations, real r0, both compare and branch flag
    // consumers. The first comparison is observable on expiry. The
    // second branch must see the successor's updated value instead.
    const next = pc + 12, fp = next + 16;
    const check = await prepare([asm.addi(0, 3, 1), asm.cmplwi(0, 7), asm.b(pc + 8, next),
      asm.ori(5, 0, 1), asm.addi(6, 5, 3), asm.cmplwi(6, 10), asm.beq(fp - 4, other), ...fpExit(fp)], [next]);
    for (const input of [0, 5, 6, 0xffffffff]) {
      state[3] = input;
      const exit = input === 5 || input === 6;
      check(pc, 3, 3, 0, next, 1);
      check(pc, 7, 5, equal, exit ? other : fp, 2, next);
      check(pc, exit ? 7 : 9, 11, 0, exit ? other : final, 2, next);
    }

    // An interior entry shares an instruction suffix. Only the chosen
    // arm may run the generated successor. Both stay valid cold entries.
    const fall = pc + 8, suffix = pc + 12, end = pc + 20;
    const shared = await prepare([asm.addi(3, 3, 1), asm.beq(pc + 4, suffix),
      asm.addi(3, 3, 2), asm.addi(3, 3, 3), asm.b(pc + 16, end), ...fpExit(end)], [fall, suffix]);
    for (const [cr, entry, length] of [[0, fall, 3], [equal, suffix, 2]]) {
      shared(pc, 2, 2, cr, entry, 1);
      shared(pc, length + 2, 3, cr, end, 2, entry);
      shared(pc, length + 4, 12, cr, final, 2, entry);
      shared(entry, length, 1, cr, end, 1);
    }

    // A budget exit at A after the pair and a second trip through
    // the same hot edge must read the committed result of the first.
    const loop = await prepare([asm.addi(3, 3, 1), asm.b(pc + 4, fall),
      asm.addi(3, 3, 2), asm.beq(pc + 12, pc), ...fpExit(pc + 16)], [fall]);
    loop(pc, 4, 4, equal, pc, 2, fall);
    loop(pc, 6, 5, equal, fall, 3, fall);
    loop(pc, 8, 7, equal, pc, 4, fall, {repeats:2});
    loop(fall, 6, 5, equal, pc, 3, fall);

    // A direct transfer can now reach the cold B entry on its own backedge.
    const self = await prepare([asm.addi(3, 3, 1), asm.b(pc + 4, fall),
      asm.addi(3, 3, 2), asm.beq(pc + 12, fall), ...fpExit(pc + 16)], [fall]);
    self(pc, 6, 5, equal, fall, 3, fall);

    // Retain ordinary edits for an independent successor and one that
    // exceeds the eight-cycle inline limit.
    for (const length of [2, 9]) {
      const r = length === 2 ? 7 : 3;
      const ops = Array.from({length:length - 1}, () => asm.addi(r, r, 1));
      const end = fall + 4 * length;
      await prepare([asm.addi(3, 3, 1), asm.b(pc + 4, fall), ...ops,
        asm.b(end - 4, end), ...fpExit(end)]);
    }
    assert.ok(taken > 0);
    return {programs, taken};
  } finally {
    state.set(original);
    core.module._free(counter);
  }
}
