// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {RegionLowering} from './lower.js';
import {instrumentFragment} from '../gpr-traffic/emit.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);

// Execute a counter at the rewritten branch. An early exit at the
// original downcount check must never reach this instruction.
export function checkBranches({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const address = core.module._malloc(8) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 1);
  let cases = 0, reached = 0;
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'branches');
  const marked = new RegionLowering(module, (fragment, offset) => {
    assert.equal(fragment.code[offset], 0x0c);
    return instrumentFragment({...fragment, sites:[{offset, address, edge:false}]});
  }, 'branches');
  const exit = pc + 256;
  function compare(words, changed, paths) {
    const input = new Uint32Array(248);
    input[3] = 0x7fffffff;
    input[37] = 0x2032;
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    const candidate = plain.lower(source);
    assert.equal(candidate !== source, changed);
    const control = cppRegion(source);
    const handles = [control, cppRegion(candidate), cppRegion(marked.lower(source))];
    for (const {taken = false, steps, budget = 15, offset = 0, fp = true, status = 0, hit} of paths) {
      input[32] = taken ? 0x20000000 : 0;
      input[37] = fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(input, pc + offset);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      for (const [index, handle] of handles.entries()) {
        reset();
        hits[0] = 0n;
        assert.equal(core.runRegion(handle), status);
        assert.deepEqual(snapshot(), expected, 'Branch mismatch on arm ' + index);
        if (!changed || index !== 2 || budget <= 2 || offset !== 0) assert.equal(hits[0], 0n);
        if (index === 2 && hit !== undefined) assert.equal(hits[0], BigInt(hit));
        reached += Number(hits[0]);
      }
      ++cases;
    }
  }
  try {
    const start = asm.addi(3, 3, 1);
    const end = [asm.addi(4, 3, 1), asm.b(pc + 12, exit)];
    const paths = [{steps:4}, {steps:2, budget:2}, {steps:2, budget:1, taken:true}, {steps:2, offset:8}];
    // One potentially forward arm and a guaranteed external miss.
    compare([start, asm.beq(pc + 4, exit + 4), ...end], true,
      [...paths, {steps:2, taken:true, hit:1}]);
    // Two external arms.
    compare([start, asm.beq(pc + 4, exit)], true,
      [{steps:2, hit:1}, {steps:2, taken:true, hit:1}]);
    // Two direct successors. Cover both dense and sparse dispatch tables.
    for (const distance of [16, 80]) {
      const fill = Array((distance - 16) / 4).fill(0);
      compare([start, asm.beq(pc + 4, pc + distance), ...end, ...fill,
        asm.addi(4, 3, -1), asm.b(pc + distance + 4, exit)], true,
        [...paths, {steps:4, taken:true}, {steps:2, offset:distance}]);
    }
    // Two edits in one function. The marker belongs to the first
    // redirected branch only, even on a direct entry to the second.
    compare([start, asm.beq(pc + 4, exit), start, asm.bc(4, 2, pc + 12, exit + 4),
      asm.addi(4, 3, 2), asm.b(pc + 20, exit)], true,
      [{steps:2, taken:true, hit:1}, {steps:4, hit:0}, {steps:2, offset:8, hit:0},
        {steps:4, offset:8, taken:true, hit:0}, {steps:4, budget:3, hit:0}]);
    // A later guarded FP block does not intercept an unrelated external
    // miss. The other path must still return to Dolphin with FP disabled.
    compare([start, asm.beq(pc + 4, exit), start, asm.beq(pc + 12, exit + 4),
      0xfc221824, asm.b(pc + 20, exit)], true,
      [{steps:2, fp:false, taken:true, hit:1}, {steps:4, fp:false, status:1, hit:0},
        {steps:6, hit:0}]);
    // Backedges and FP guards still require the original dispatcher.
    compare([start, asm.beq(pc + 4, pc), ...end], false,
      [...paths, {steps:6, budget:5, taken:true}]);
    compare([start, asm.beq(pc + 4, exit + 4), 0xfc221824, asm.b(pc + 12, exit)], false,
      [{steps:2, fp:false, status:1}, {steps:2, fp:false, taken:true}, {steps:4}]);
    assert.deepEqual(plain.report(), marked.report());
    assert.equal(plain.report().redirected, 7);
    assert.equal(cases, 35);
    assert.equal(reached, 7);
    console.log('Dolphin branch comparisons', {fprf, cases, reached, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
