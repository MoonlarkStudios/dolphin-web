// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;

// Charge only taken trips around the first new loop. Helper counters
// distinguish an executed fallback or halt from an untaken guard.
function instrument(fragment, offset, address) {
  const op = fragment.code[offset];
  assert.ok(op === 0x0c || op === 0x0d);
  const sites = [{offset, address, edge:op === 0x0d}];
  for (const r of fragment.relocs) {
    if (r.kind !== 'import') continue;
    assert.equal(fragment.code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:address + 8, edge:false});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

export function checkRepeat({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'repeat');
  const address = core.module._malloc(16) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 2);
  const marked = new RegionLowering(module, (f, at) => instrument(f, at, address), 'repeat');
  let cases = 0, reached = 0, calls = 0;

  function compile(name, words, repeats = 1, carried) {
    const input = new Uint32Array(248);
    input[3] = 0xfffffffe;
    input[4] = 0x89abcdef;
    input[5] = scratch;
    input[6] = 8;
    input[31] = 7;
    input[37] = 0x2032;
    input.set([0x78563412, 0x11223344, 0x803f, 0x4040], 176);
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source, name);
    const control = cppRegion(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const after = plain.report();
    assert.equal(candidate !== source, repeats > 0, name);
    assert.equal(after.repeats - before.repeats, repeats, name);
    if (carried !== undefined) assert.equal(after.carried - before.carried, carried, name);
    assert.deepEqual(candidate.entries, source.entries, name);
    const handles = [control, cppRegion(candidate), cppRegion(marked.lower(source))];

    return (steps, trips, {start = 0, budget = 100, ctr = 3, eq = false, msr = 0x2032,
      base = scratch, status = 0, helpers = 0} = {}) => {
      input[5] = base;
      input[32] = eq ? 0x20000000 : 0;
      input[35] = ctr;
      input[37] = msr;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) {
        const trap = status === 3 && i === steps - 1;
        assert.equal(core.interpretOne(), Number(trap), name);
      }
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        hits.fill(0n);
        const label = [name, start, budget, ctr, eq, msr, i].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.deepEqual([...hits], i === 2 ? [BigInt(trips), BigInt(helpers)] : [0n, 0n], label);
      }
      reached += Number(hits[0]);
      calls += Number(hits[1]);
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, beq} = asm;
    const increment = addi(3, 3, 1);
    const bdnz = (at, target) => asm.bc(16, 0, pc + at, pc + target);
    const exit = pc + 256;
    const always = compile('unconditional', [increment, addi(31, 31, -3), b(pc + 8, pc)], 1, 2);
    always(3, 0, {budget:2});
    always(3, 0, {budget:3});
    always(6, 1, {budget:4});
    always(6, 1, {budget:6});
    assert.equal(always(9, 2, {budget:7})[3], 1);
    always(0, 0, {start:4, status:1}); // Not an entry.

    const conditional = compile('external fallthrough', [increment, beq(pc + 4, pc)], 1, 1);
    conditional(2, 0);
    conditional(2, 0, {eq:true, budget:2});
    conditional(4, 1, {eq:true, budget:3});
    conditional(8, 3, {eq:true, budget:8});
    conditional(6, 2, {eq:true, budget:5});

    // The counter reaches zero on the third trip. Enter each block cold
    // and exercise the opposite extreme where decrementing zero wraps.
    const counted = compile('bdnz', [addi(3, 3, -5), b(pc + 4, pc + 8),
      addi(3, 3, 3), addi(31, 3, 4), bdnz(16, 8), addi(4, 31, 1), b(pc + 24, exit)]);
    assert.equal(counted(13, 2)[35], 0);
    counted(7, 0, {ctr:1});
    counted(11, 2, {start:8});
    counted(2, 0, {start:20});
    counted(9, 2, {start:8, ctr:0, budget:7});
    counted(5, 0, {budget:5});
    counted(8, 1, {budget:6});

    // Slow unmapped accesses use helpers and do not halt with the MMU off.
    const stw = (36 << 26) | (4 << 21) | (5 << 16);
    const memory = compile('memory', [asm.lwz(4, 5, 0), addi(4, 4, 1), stw, bdnz(12, 0)]);
    assert.equal(memory(12, 2)[176], 0x7b563412);
    memory(12, 2, {base:0x00100000, helpers:6});
    memory(4, 0, {ctr:1});
    const store = compile('no proven GPRs', [stw, bdnz(4, 0)], 1, 0);
    assert.equal(store(6, 2)[176], 0xefcdab89);
    store(6, 2, {base:0x00100000, helpers:3});

    // psq_lux f1,r5,r6 updates r5 through the interpreter helper. Even
    // the third iteration must read the value left by the previous call.
    const psqLux = (4 << 26) | (1 << 21) | (5 << 16) | (6 << 11) | (38 << 1);
    const fpBody = [psqLux, addi(7, 5, 1), bdnz(16, 8)];
    const fp = compile('FP loop', [increment, b(pc + 4, pc + 8), ...fpBody]);
    assert.equal(fp(11, 2, {helpers:3})[7], scratch + 25);
    fp(9, 2, {start:8, helpers:3});
    fp(2, 0, {msr:0x32, status:1});
    fp(0, 0, {start:8, msr:0x32, status:1});

    // A second transformed loop has no branch probe. With FP disabled,
    // keep repeating the integer block until its own budget expires.
    const two = compile('two loops', [increment, beq(pc + 4, pc), ...fpBody], 2);
    two(11, 0, {helpers:3});
    two(6, 2, {eq:true, msr:0x32, budget:5});
    two(2, 0, {msr:0x32, status:1});

    // In user mode mfmsr traps via the system import after the last
    // iteration. The helper must see the preceding dirty r4 and the
    // remaining budget. The test core reports a taken exception as 3.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const halt = compile('privilege trap', [increment, bdnz(4, 0),
      addi(4, 3, 1), mfmsr, b(pc + 16, exit)]);
    halt(9, 2);
    halt(8, 2, {msr:0x6032, status:3, helpers:1});
    halt(2, 0, {start:8, msr:0x6032, status:3, helpers:1});
    halt(6, 2, {msr:0x6032, budget:6});

    // A two-block cycle must keep using the original dispatch loop.
    compile('pair', [increment, b(pc + 4, pc + 8), increment, b(pc + 12, pc)], 0, 0)(6, 0, {budget:6});
    const report = plain.report();
    assert.deepEqual(report, marked.report());
    assert.deepEqual({cases, reached, calls, repeats:report.repeats}, {cases:35, reached:37, calls:20, repeats:9});
    console.log('Dolphin repeat comparisons', {fprf, cases, reached, calls, ...report});
  } finally {
    core.module._free(address);
  }
}
