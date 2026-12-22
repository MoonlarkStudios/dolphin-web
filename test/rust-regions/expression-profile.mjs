// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic, already translated Dolphin fragments. Keep this separate
// from the gameplay clocks and the normal correctness suite.
import assert from 'node:assert/strict';
import {expressionBinder} from './expressions.js';
import {readWords} from './direct-oracle.mjs';

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const half = values.length / 2;
  return (sorted[half - 1] + sorted[half]) / 2;
}

export async function profileExpressions({core, pc, asm, identity, regionHash, translate, claimEntries,
    census, analysis, fprf}) {
  const binders = [false, true].map(batch => expressionBinder(census, analysis, {
    identity, readWords:(at, n) => readWords(core, at, n), regionHash, batch
  }));
  for (const blocks of [1, 2, 4, 8, 16, 32, 63]) {
    // A final opaque FP block keeps every measured branch internal.
    const words = [];
    for (let i = 0; i < blocks; ++i) {
      const at = pc + 8 * i;
      words.push(asm.addi(3, 3, i + 1), asm.b(at + 4, at + 8));
    }
    words.push(0xfc22182a, asm.b(pc + 8 * blocks + 4, pc + 1024));
    const translation = await translate(words);
    const [owner] = claimEntries([translation.fragment]);
    const jobs = binders.map(bind => bind(translation, words));
    const baseline = jobs[0](owner);
    assert.equal(baseline?.edits.length, blocks);
    assert.deepEqual(jobs[1](owner), baseline);
    const iterations = Math.max(24, Math.ceil(768 / blocks));
    const times = [[], []];
    for (let round = -4; round < 10; ++round) {
      for (const arm of round % 2 ? [1, 0] : [0, 1]) {
        const compile = jobs[arm];
        let count = 0;
        const start = performance.now();
        for (let i = 0; i < iterations; ++i) count += compile(owner).edits.length;
        const elapsed = performance.now() - start;
        assert.equal(count, iterations * blocks);
        if (round >= 0) times[arm].push(1000 * elapsed / iterations);
      }
    }
    const [singleUs, batchUs] = times.map(median);
    console.log('Direct fragment profile', JSON.stringify({fprf, blocks, iterations, singleUs, batchUs,
      pairedPercent:median(times[1].map((v, i) => 100 * (v / times[0][i] - 1)))}));
  }
}
