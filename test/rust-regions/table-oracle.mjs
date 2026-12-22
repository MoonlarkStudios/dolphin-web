// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);

// Eight adjacent blocks and one distant successor force a sparse head.
// Enter each label independently. A bctr can also revisit the table and
// select a hole, a backedge or a PC outside the translated range.
export function checkTables({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'tables');
  const address = core.module._malloc(8) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 1);
  const marked = new RegionLowering(module, (fragment, offset) =>
    instrumentSites({...fragment, sites:[{offset, address, edge:false}]}), 'tables');
  const far = pc + 512, exit = far + 16;
  let cases = 0, reached = 0;
  try {
    for (const floating of [false, true]) {
      const words = [];
      for (let i = 0; i < 7; ++i) {
        const op = floating && i === 3 ? 0xfc221824 : asm.addi(3, 3, i + 1);
        words.push(op, asm.beq(pc + i * 8 + 4, far));
      }
      words.push(asm.mtctr(6), asm.bctr());
      while (words.length < 128) words.push(0);
      words.push(asm.addi(4, 3, 15), asm.b(far + 4, exit));
      const input = new Uint32Array(248);
      input[3] = 0xfffffff4;
      input[37] = 0x2032;
      input[57] = 0x40080000;
      core.load(pc, bigEndian(words));
      core.loadState(input, pc);
      const source = core.translate(pc, {ranges:[[pc, far + 8]], mask});
      assert.equal(source.entries.length, 9);
      const original = structuredClone(source);
      const candidate = plain.lower(source);
      assert.notEqual(candidate, source);
      assert.deepEqual(candidate.entries, source.entries);
      const handles = [cppRegion(source), cppRegion(candidate), cppRegion(marked.lower(source))];
      assert.deepEqual(source, original);

      function compare(start, steps, visits, {eq = false, fp = true, status = 0,
        target = exit, budget = 100} = {}) {
        input[6] = target;
        input[32] = eq ? 0x20000000 : 0;
        input[37] = fp ? 0x2032 : 0x32;
        const reset = () => {
          core.loadState(input, start);
          core.setDowncount(budget);
        };
        reset();
        for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
        const expected = snapshot();
        for (const [i, handle] of handles.entries()) {
          reset();
          hits[0] = 0n;
          const label = [floating, start - pc, steps, budget, eq, fp, i].join(' ');
          assert.equal(core.runRegion(handle), status, label);
          assert.deepEqual(snapshot(), expected, label);
          assert.equal(hits[0], i === 2 ? BigInt(visits) : 0n, label);
          reached += Number(hits[0]);
        }
        ++cases;
      }

      for (let i = 0; i < 8; ++i) compare(pc + 8 * i, 16 - 2 * i, 2);
      compare(far, 2, 0);
      compare(pc, 4, 1, {eq:true});
      compare(pc, 2, 1, {budget:2});
      compare(pc + 56, 2, 2, {target:pc + 4});
      compare(pc + 56, 2, 2, {target:pc - 4});
      compare(pc + 56, 4, 1, {target:far});
      // Three trips at three cycles per mtctr / bctr pair.
      compare(pc + 56, 6, 3, {target:pc + 56, budget:9});
      if (floating) {
        compare(pc + 24, 0, 0, {fp:false, status:1});
        compare(pc, 6, 1, {fp:false, status:1});
      }
    }
    assert.deepEqual(plain.report(), marked.report());
    assert.equal(plain.report().tables, 16);
    assert.equal(cases, 32);
    assert.equal(reached, 53);
    console.log('Dolphin dispatch table comparisons', {fprf, cases, reached, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
