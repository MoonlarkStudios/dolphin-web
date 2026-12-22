// SPDX-License-Identifier: GPL-2.0-or-later
// Link the original C++ body, the cycle edit and its instrumented twin.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const scratch = 0x8010_0000;

// Only a taken B -> A counts. Record helper invocations separately so a
// fault or an exhausted budget cannot masquerade as another iteration.
function instrument(fragment, branches, address) {
  const {code, relocs} = fragment;
  const sites = branches.map((offset, i) => {
    assert.deepEqual([...code.subarray(offset, offset + 2)], [0x0d, 0]);
    assert.ok(i < 2);
    return {offset, address:address + 8 * i, edge:true};
  });
  for (const r of relocs) {
    if (r.kind !== 'import') continue;
    assert.equal(code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:address + 16, edge:false});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

export async function checkCycle({core, pc, asm, base, translate, claimEntries, cppRegion,
    snapshot, fprf, worker}) {
  const {addi, b, bc, beq, lwz} = asm;
  const inc = addi(3, 3, 1);
  const bdnz = (at, target) => bc(16, 0, pc + at, pc + target);
  const exit = pc + 256;
  const plain = new RegionLowering(worker, undefined, 'cycle');
  const address = core.module._malloc(24) >>> 0;
  assert.ok(address && address % 8 === 0);
  const marked = new RegionLowering(worker, (f, at, branches) => {
    assert.equal(branches[0], at);
    return instrument(f, branches, address);
  }, 'cycle');
  let cases = 0, reached = 0, calls = 0;

  async function prepare(name, words, edits = 1, entries) {
    const job = await translate(words.map(n => n >>> 0));
    assert.ok(job.packet && job.fragment, name);
    const [source] = claimEntries([job.fragment]);
    if (entries) assert.deepEqual(source.entries, entries.map(at => pc + at), name);
    const original = structuredClone(source);
    const before = plain.report().cycles;
    const result = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.deepEqual(plain.report(), marked.report(), name);
    assert.equal(plain.report().cycles - before, edits, name);
    assert.equal(result !== source, edits > 0, name);
    assert.deepEqual(result.entries, source.entries, name);
    assert.deepEqual(result.heapBases, source.heapBases, name);
    assert.equal(result.relocs.length, source.relocs.length, name);
    for (const [i, {offset, ...target}] of result.relocs.entries()) {
      const {offset:old, ...prior} = source.relocs[i];
      assert.deepEqual(target, prior, name);
      if (target.kind === 'hint') assert.equal(result.code[offset], source.code[old], name);
      else assert.deepEqual(result.code.slice(offset - 1, offset + 5), source.code.slice(old - 1, old + 5), name);
    }
    const handles = [source, result, counted].map(f => cppRegion(f));
    if (edits) assert.equal(new Set(handles).size, 3, name);

    return (steps, trips, {start = 0, budget = 100, ctr = 3, eq = false, msr = 0x2032,
        regs = {}, status = 0, helpers = 0, second = 0} = {}) => {
      const state = new Uint32Array(248);
      state.set([0xfffffffe, 0x89abcdef, scratch, 8], 3);
      state[31] = 7;
      state[32] = eq ? 0x20000000 : 0;
      state[35] = ctr;
      state[37] = msr;
      state.set([0x78563412, 0x11223344, 0x803f, 0x4040], 176);
      Object.assign(state, regs);
      const reset = () => {
        core.loadState(state, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(), Number(status === 3 && i === steps - 1), name);
      const expected = snapshot();
      let fields;
      for (const [i, handle] of handles.entries()) {
        reset();
        const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 3);
        hits.fill(0n);
        const label = [name, cases, start, budget, ctr, eq, msr, i].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        // Packed CR equality alone can hide stale lazy comparison fields.
        const raw = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
        if (!i) fields = raw.slice();
        else assert.deepEqual(raw, fields, label);
        assert.deepEqual([...hits], i === 2 ? [BigInt(trips), BigInt(second), BigInt(helpers)] : [0n, 0n, 0n], label);
        reached += Number(hits[0] + hits[1]);
        calls += Number(hits[2]);
      }
      ++cases;
      return expected;
    };
  }

  try {
    // Both entry orders, including expiry immediately before each transfer.
    const always = await prepare('unconditional', [inc, b(pc + 4, pc + 8),
      addi(31, 3, -1), b(pc + 12, pc)]);
    for (const start of [0, 8]) for (let budget = 1; budget <= 13; ++budget) {
      const blocks = Math.ceil(budget / 2);
      const trips = Math.floor((blocks - Number(start === 0)) / 2);
      always(2 * blocks, trips, {start, budget});
    }
    always(0, 0, {start:4, status:1});

    const counted = await prepare('conditional arms', [inc, beq(pc + 4, exit),
      addi(31, 3, 1), bdnz(12, 0), addi(4, 31, 1), b(pc + 20, exit + 4)]);
    assert.equal(counted(14, 2)[35], 0);
    counted(12, 2, {start:8});
    counted(2, 0, {start:16});
    counted(2, 0, {eq:true});
    counted(4, 1, {start:8, eq:true});
    counted(10, 2, {ctr:0, budget:9});

    // The translator emits the taken target M before B. Enter M from A,
    // from B after the loop, or directly, including a privileged trap.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const middle = await prepare('interior helper', [inc, beq(pc + 4, pc + 16),
      addi(31, 3, 1), bdnz(12, 0), addi(4, 31, 1), mfmsr, b(pc + 24, exit)], 1, [0, 16, 8]);
    middle(15, 2);
    middle(13, 2, {start:8});
    middle(5, 0, {eq:true});
    middle(3, 0, {start:16});
    middle(14, 2, {msr:0x6032, status:3, helpers:1});
    middle(2, 0, {start:16, msr:0x6032, status:3, helpers:1});
    middle(12, 2, {msr:0x6032, budget:12});

    // An opaque M can redispatch to B or leave the region. mtctr/bctr
    // costs three cycles. M -> B -> A -> M consumes ten in all.
    const indirect = await prepare('interior bctr', [inc, beq(pc + 4, pc + 16),
      addi(31, 3, 1), bdnz(12, 0), asm.mtctr(6), asm.bctr()], 1, [0, 16, 8]);
    indirect(14, 2, {regs:{6:exit}});
    indirect(4, 0, {eq:true, regs:{6:exit}});
    indirect(8, 1, {start:16, eq:true, regs:{6:pc + 8}, budget:10});

    const stw = (36 << 26) | (4 << 21) | (5 << 16);
    const memory = await prepare('memory', [lwz(4, 5, 0), b(pc + 4, pc + 8),
      addi(4, 4, 1), stw, bdnz(16, 0)]);
    assert.equal(memory(15, 2)[176], 0x7b563412);
    memory(15, 2, {regs:{5:0x00100000}, helpers:6});
    memory(2, 0, {budget:2});

    // Disabled FP must refuse either entry to the FP block, including a
    // taken branch with budget left. An expired branch never tests FP.
    const lfs = (48 << 26) | (1 << 21) | (5 << 16);
    const header = await prepare('FP header', [lfs, b(pc + 4, pc + 8), inc, bdnz(12, 0)]);
    header(12, 2);
    header(0, 0, {msr:0x32, status:1});
    header(2, 0, {start:8, msr:0x32, status:1});
    header(2, 0, {start:8, msr:0x32, budget:2});
    header(2, 0, {start:8, msr:0x32, ctr:1});

    // The second lfs faults after the first iteration updated r5.
    const latch = await prepare('FP latch', [addi(5, 5, 1), b(pc + 4, pc + 8), lfs, bdnz(12, 0)]);
    latch(2, 0, {msr:0x32, status:1});
    latch(0, 0, {start:8, msr:0x32, status:1});
    const fault = latch(7, 1, {regs:{5:scratch - 1}, status:3, helpers:1});
    assert.equal(fault[240], pc + 8);
    assert.equal(fault[242], scratch + 1);

    // Count each pair independently, both after leaving the first and
    // after an independent entry to the second.
    const two = await prepare('two pairs', [inc, b(pc + 4, pc + 8), inc, beq(pc + 12, pc),
      inc, b(pc + 20, pc + 24), inc, bdnz(28, 16)], 2);
    two(16, 0, {second:2});
    two(12, 0, {start:16, second:2});
    two(10, 2, {eq:true, budget:9});

    // A length-two backward displacement alone is insufficient.
    const three = await prepare('three bodies', [inc, b(pc + 4, pc + 8),
      inc, b(pc + 12, pc + 16), inc, bdnz(20, 0)], 0);
    three(18, 0);
    const self = await prepare('self only', [inc, bdnz(4, 0)], 0);
    self(6, 0);
    assert.ok(reached && calls);
    console.log('Dolphin cycle comparisons', {fprf, cases, reached, calls, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
