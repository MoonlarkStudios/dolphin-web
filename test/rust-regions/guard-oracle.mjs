// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';
import {BatchPipeline} from './pipeline.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;

// One operation on f1 at -4(r3) or r3 + r4, followed by an external branch.
// PSQ uses GQR0 and either one or two lanes. The short budget checks that
// the region charges the full block even on the imported helper path.
export function checkGuards({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf, corrected = false}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'guards');
  const batch = corrected && new BatchPipeline(module);
  const address = core.module._malloc(16) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 2);
  let cases = 0, reached = 0, helpers = 0;
  // Count the first rewritten guard and the actual fallback call separately.
  // The import relocation names the padded index immediately after 'call'.
  const marked = new RegionLowering(module, (fragment, offset) => {
    const imports = fragment.relocs.filter(r =>
      r.kind === 'import' && ['lfs', 'stfs', 'lfd', 'fp'].includes(r.name));
    assert.equal(imports.length, 1);
    const call = imports[0].offset - 1;
    assert.ok(offset < call);
    assert.deepEqual([...fragment.code.subarray(offset, offset + 2)], [0x20, 1]); // local.get EA
    assert.equal(fragment.code[call], 0x10);
    return instrumentFragment({...fragment, sites:[
      {offset, address, edge:false}, {offset:call, address:address + 8, edge:false}
    ]});
  }, 'guards');

  function check(opcode, single, indexed = false) {
    const psq = opcode >= 56;
    const load = opcode < 52 || opcode === 56 || opcode === 57;
    const update = opcode % 2 === 1;
    const field = psq ? (single << 15) | 0xffc : 0xfffc;
    const address = indexed ? (31 << 26) | (4 << 11) | ((535 + 32 * (opcode - 48)) << 1) :
      (opcode << 26) | field;
    const op = address | (1 << 21) | (3 << 16);
    const input = new Uint32Array(248);
    if (indexed) input[4] = -4;
    input[37] = 0x2032;
    input.set([0, 0x400a0000, 0, 0xc0200000], 52); // f1 = (3.25, -8.0)
    input.set([0x2221203f, 0x25242340, 0x28272641], 176);
    core.load(pc, bigEndian([op, asm.b(pc + 4, pc + 128)]));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 8]], mask});
    assert.ok(source, 'Missing C++ guard fixture');
    const control = cppRegion(source);
    const before = plain.report().guards;
    const lowered = plain.lower(source);
    assert.notEqual(lowered, source);
    // A PSQ load also has a second MEM1 check for signed 16-bit elements.
    assert.equal(plain.report().guards - before, psq && load ? 2 : 1);
    const handles = [control, cppRegion(lowered), cppRegion(marked.lower(source))];
    if (batch) {
      const candidate = batch.lower(source);
      assert.notEqual(candidate, source);
      handles.push(cppRegion(candidate));
    }

    function compare(effective, {fp = true, helper = false, gqr = 0} = {}) {
      input[3] = effective + 4;
      input[37] = fp ? 0x2032 : 0x32;
      input[38] = gqr;
      const reset = () => {
        core.loadState(input, pc);
        core.setDowncount(1);
      };
      const fault = !psq && Boolean(effective & 3);
      const halt = corrected && fp && fault;
      reset();
      if (fp) {
        assert.equal(core.interpretOne(), Number(halt));
        if (!halt) assert.equal(core.interpretOne(), 0);
      }
      const expected = snapshot();
      assert.equal(expected[3], fp && update && !fault ? effective : input[3]);
      assert.equal(expected[47], halt ? 0x600 : fp ? pc + 128 : pc);
      if (halt) assert.equal(expected[240], pc, 'Alignment SRR0');
      if (!psq && (effective & 3)) assert.equal(expected[242], effective, 'Alignment DAR');
      for (const [i, handle] of handles.entries()) {
        reset();
        hits.fill(0n);
        const label = 'guard opcode ' + opcode + ', indexed ' + indexed + ', single ' + single + ', arm ' + i;
        assert.equal(core.runRegion(handle), halt ? 3 : fp ? 0 : 1, label);
        // The pinned C++ suffix incorrectly assigns RA after an alignment
        // exception. Isolate this one known control difference. Both Rust
        // variants must match the full interpreter state in every case.
        const reference = expected.slice();
        if (!corrected && i === 0 && update && fault) reference[3] = effective;
        assert.deepEqual(snapshot(), reference, label);
        assert.equal(hits[0], i === 2 && fp ? 1n : 0n, label);
        assert.equal(hits[1], i === 2 && helper ? 1n : 0n, label);
        reached += Number(hits[0]);
        helpers += Number(hits[1]);
      }
      ++cases;
    }

    compare(scratch);
    compare(scratch + 4); // A doubleword needs only word alignment.
    compare(scratch + 0x40000000); // Uncached alias of the same bytes.
    compare(scratch - 0x80000000, {helper:true}); // Unmapped with the test BATs.
    compare(scratch, {fp:false});
    // PSQ permits unaligned accesses. Scalar updates must preserve RA
    // on all three misalignments and still record the fault address.
    for (const low of [1, 2, 3]) compare(scratch + low, {helper:!psq});
    if (psq) {
      // Signed 16-bit loads use the second fast path. Unsigned byte stores
      // with scale zero require the helper.
      compare(scratch, {gqr:load ? 7 << 16 : 4, helper:!load});
    }
  }

  try {
    for (const opcode of [48, 49, 50, 51, 52, 53, 54, 55]) check(opcode, false);
    for (const opcode of [49, 51, 53, 55]) check(opcode, false, true);
    for (const opcode of [56, 57, 60, 61]) {
      check(opcode, false);
      check(opcode, true);
    }
    assert.deepEqual(plain.report(), marked.report());
    assert.deepEqual({cases, reached, helpers}, {cases:168, reached:148, helpers:60});
    if (batch) assert.equal(batch.report().stages[0].guards, plain.report().guards);
    console.log('Dolphin guard comparisons', {fprf, corrected, cases, reached, helpers, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
