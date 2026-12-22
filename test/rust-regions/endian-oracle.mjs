// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {lowerEndian} from './endian.js';
import {BatchPipeline} from './pipeline.js';

const batchFile = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;
const alias = 0xc010_0000;
const unmapped = 0x0010_0000;
const modes = ['load', 'other', 'both'];

// Use distinct slots for every selected reversal, then one for actual
// helper calls. A bypassed RAM arm must never charge its reversal.
function instrument({fragment, sites:{loads, others}}, address) {
  const {code, relocs} = fragment;
  const sites = [...loads, ...others].map((offset, i) => ({offset, address:address + 8 * i, edge:false}));
  const helper = address + 8 * sites.length;
  for (const r of relocs) {
    if (r.kind !== 'import') continue;
    assert.equal(code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:helper, edge:false});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

function checkRelocations(source, result) {
  assert.deepEqual(result.entries, source.entries);
  assert.deepEqual(result.heapBases, source.heapBases);
  assert.equal(result.relocs.length, source.relocs.length);
  for (const [i, {offset, ...target}] of result.relocs.entries()) {
    const {offset:old, ...prior} = source.relocs[i];
    assert.deepEqual(target, prior);
    if (target.kind === 'hint') assert.equal(result.code[offset], source.code[old]);
    else assert.deepEqual(result.code.slice(offset - 1, offset + 5), source.code.slice(old - 1, old + 5));
  }
}

export async function checkEndian({core, pc, asm, base, translate, claimEntries, cppRegion,
    snapshot, fprf, worker}) {
  const lower = lowerEndian(worker);
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(batchFile)));
  const input = new Uint32Array(248);
  input[3] = scratch;
  input[7] = alias + 32;
  input[8] = scratch + 64;
  input[35] = 3;
  input[37] = 0x2032;
  input.set([0x7fff8001, 0x01234567, 0xfedcba98, 0x80000000, 0xffffffff], 176);
  const bytes = new DataView(input.buffer, 176 * 4, 256);
  const slots = 9; // lfd and stfd have eight reversal sites in total.
  const address = core.module._malloc(8 * slots) >>> 0;
  assert.ok(address && address % 8 === 0);
  let cases = 0, comparisons = 0, helpers = 0, controlDifferences = 0;
  const reached = {cpp:{load:0, other:0, both:0}, batch:{load:0, other:0, both:0}};
  const select = (mode, loads, others) =>
    [...(mode === 'other' ? [] : loads), ...(mode === 'load' ? [] : others)];

  async function prepare(name, words, loadCount, otherCount) {
    assert.ok(loadCount + otherCount < slots);
    const job = await translate(words.map(n => n >>> 0));
    assert.ok(job.packet && job.fragment, name);
    const [source] = claimEntries([job.fragment]);
    const handles = [];
    const batched = batch.lower(source);
    const inputs = [['cpp', source]];
    if (batched !== source) inputs.push(['batch', batched]);
    for (const [stage, body] of inputs) {
      handles.push({label:stage, handle:cppRegion(body)});
      const original = structuredClone(body);
      for (const mode of modes) {
        const label = [name, stage, mode].join(' ');
        const result = lower(body, mode);
        const {fragment, loads, others, sites} = result;
        assert.deepEqual(body, original, label);
        const n = mode === 'other' ? 0 : loadCount;
        const m = mode === 'load' ? 0 : otherCount;
        assert.deepEqual([loads, others], n + m < 2 ? [0, 0] : [n, m], label);
        assert.deepEqual([sites.loads.length, sites.others.length], [loads, others], label);
        if (n + m < 2) {
          assert.equal(fragment, body, label);
          continue;
        }
        assert.notEqual(fragment, body, label);
        checkRelocations(body, fragment);
        for (const offsets of [sites.loads, sites.others])
          assert.ok(offsets.every((at, i) => Number.isInteger(at) && (!i || offsets[i - 1] < at)), label);
        assert.equal(new Set([...sites.loads, ...sites.others]).size, loads + others, label);
        handles.push({label, handle:cppRegion(fragment)},
          {label:label + ' marked', stage, mode, handle:cppRegion(instrument(result, address))});
      }
    }

    return (steps, loads, others, {regs = {}, start = 0, budget = 100, status = 0,
        calls = 0, uncached = false} = {}) => {
      assert.deepEqual([loads.length, others.length], [loadCount, otherCount], name);
      const state = Object.assign(input.slice(), regs);
      const reset = () => {
        core.loadState(state, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(), Number(status === 3 && i === steps - 1), name);
      const expected = snapshot();
      // One dedicated cache-inhibited stw case below. The MMU duplicates
      // the rotated payload across the eight-byte interval. C++ writes just
      // the four bytes. Pin both results exactly and check all of MEM1.
      let reference = expected, ram;
      if (uncached) {
        assert.equal(state[7], alias + 1);
        assert.deepEqual([...expected.slice(176, 178)], [0xff80017f, 0xff80017f]);
        reference = expected.slice();
        reference.set([0xff800101, 0x0123457f], 176);
        ram = core.ram().slice();
        ram.set(new Uint8Array(reference.buffer, 176 * 4, 8), scratch & 0x01ff_ffff);
        ++controlDifferences;
      }
      let fields;
      for (const variant of handles) {
        reset();
        const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, slots);
        hits.fill(0n);
        const label = [name, cases, start, budget, variant.label].join(' ');
        assert.equal(core.runRegion(variant.handle), status, label);
        assert.deepEqual(snapshot(), reference, label);
        if (ram) assert.equal(Buffer.compare(core.ram(), ram), 0, label);
        const raw = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
        if (!fields) fields = raw.slice();
        else assert.deepEqual(raw, fields, label);
        const wanted = new BigUint64Array(slots);
        const direct = select(variant.mode, loads, others);
        if (variant.mode) wanted.set([...direct, calls].map(BigInt));
        assert.deepEqual(hits, wanted, label);
        if (variant.mode) {
          const observed = hits.subarray(0, direct.length).reduce((a, b) => a + b, 0n);
          reached[variant.stage][variant.mode] += Number(observed);
          helpers += Number(hits[direct.length]);
        }
        ++comparisons;
      }
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, bc, beq, lwz} = asm;
    const exit = pc + 256;
    const mem = (op, r, a, d = 0) => (op << 26) | (r << 21) | (a << 16) | (d & 0xffff);
    const stw = (r, a, d) => mem(36, r, a, d);
    // Byte and halfword accesses cannot contribute to the threshold.
    const narrow = await prepare('widths', [mem(34, 4, 3), lwz(6, 3, 1),
      mem(40, 5, 3, 2), b(pc + 12, exit)], 1, 0);
    narrow(4, [1], []);

    // Only "both" qualifies. The destination register is also the base,
    // and the store overlaps the load through the other MEM1 mapping.
    const copy = await prepare('overlap', [lwz(3, 3, 0), stw(3, 7), b(pc + 8, exit)], 1, 1);
    for (let low = 0; low < 4; ++low) {
      const state = copy(3, [1], [1], {regs:{3:alias + low, 7:scratch + low + 1}, budget:1});
      assert.equal(state[3], bytes.getUint32(low));
      assert.equal(new DataView(state.buffer, 176 * 4).getUint32(low + 1), state[3]);
    }
    assert.equal(copy(3, [1], [1], {regs:{7:alias + 4}})[177], input[176]);
    copy(3, [0], [1], {regs:{3:unmapped}, calls:1});
    copy(3, [1], [0], {regs:{7:unmapped}, calls:1});
    copy(3, [0], [0], {regs:{3:unmapped, 7:unmapped}, calls:2});

    // Read-only probes straddle the last complete word. loadState only
    // restores scratch, so writes stay in that window throughout.
    const edge = await prepare('RAM end', [lwz(0, 3, -4), lwz(31, 7, 0), b(pc + 8, exit)], 2, 0);
    const ram = core.ram();
    for (const view of [0x80000000, 0xc0000000]) for (let left = 4; left >= 0; --left) {
      const end = view + ram.length;
      const result = edge(3, [Number(left === 4), 1], [],
        {regs:{3:end + 4 - left, 7:end - 4}, calls:Number(left < 4)});
      assert.equal(result[31], new DataView(ram.buffer, ram.byteOffset).getUint32(ram.length - 4));
    }

    // An interior entry skips the first reversal. Each later pass must
    // read the preceding store and charge only the selected direct arms.
    const loop = await prepare('reentry', [lwz(0, 3, 0), beq(pc + 4, exit),
      stw(0, 7), lwz(4, 7, 0), stw(4, 8), addi(0, 4, 1), bc(16, 0, pc + 24, pc + 8)], 2, 2);
    assert.equal(loop(17, [1, 3], [3, 3])[4], bytes.getUint32(0) + 2);
    loop(2, [1, 0], [0, 0], {budget:2});
    loop(2, [1, 0], [0, 0], {regs:{32:0x20000000}});
    loop(15, [0, 3], [3, 3], {start:8, regs:{0:0xfffffffe}});
    loop(17, [1, 0], [0, 3], {regs:{7:unmapped}, calls:6});
    // Reproduce the C++ discrepancy in compiler/paired-body.md with all
    // three modes selected independently, including changed batch bodies.
    loop(7, [1, 1], [1, 1], {regs:{7:alias + 1, 35:1}, uncached:true});

    // Each lfd RAM/L1 arm reverses the +4 word ("other") before the
    // zero-offset word ("load"). Both stfd words are in the other class.
    const fp = await prepare('double', [mem(50, 1, 3), mem(54, 1, 7), b(pc + 8, exit)], 2, 6);
    const none = [0, 0, 0, 0, 0, 0];
    const direct = [1, 0, 1, 1, 0, 0];
    const copied = fp(3, [1, 0], direct, {regs:{3:alias + 4, 7:scratch + 32}});
    assert.deepEqual(copied.slice(184, 186), input.slice(177, 179));
    fp(0, [0, 0], none, {regs:{37:0x32}, status:1});
    fp(3, [0, 0], none, {regs:{3:unmapped, 7:unmapped + 32}, calls:2});
    for (const low of [1, 2, 3]) {
      const read = fp(1, [0, 0], none, {regs:{3:scratch + low}, calls:1, status:3});
      assert.equal(read[240], pc);
      assert.equal(read[242], scratch + low);
      const write = fp(2, [1, 0], [1, 0, 0, 0, 0, 0],
        {regs:{7:scratch + 32 + low}, calls:1, status:3});
      assert.equal(write[240], pc + 4);
      assert.equal(write[242], scratch + 32 + low);
    }
    assert.ok(helpers && Object.values(reached).every(stage => Object.values(stage).every(n => n > 0)));
    assert.equal(controlDifferences, 1);
    console.log('Dolphin endian comparisons', {fprf, cases, comparisons, reached, helpers,
      controlDifferences, batched:batch.report().changed});
  } finally {
    core.module._free(address);
  }
}
