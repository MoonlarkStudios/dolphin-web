// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the biased word guard on original and five-pass fragments.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {lowerEndian} from './endian.js';
import {RegionWorker} from './lower.js';
import {BatchPipeline} from './pipeline.js';
import {directWorkerPath, researchWorkerPath} from './routes.mjs';

const scratch = 0x8010_0000;
const alias = 0xc010_0000;
const unmapped = 0x0010_0000;

// Each original predicate ends 24 bytes after local.get 1. A store
// reverses its payload before loading the heap base. Only that immediate
// and the optional hint on the if move, each by exactly six bytes.
function checkLayout(source, result, offsets) {
  assert.equal(result.code.length, source.code.length);
  assert.deepEqual(result.entries, source.entries);
  assert.deepEqual(result.heapBases, source.heapBases);
  const hints = new Set(), heaps = new Set();
  for (const start of offsets) {
    assert.deepEqual([...source.code.subarray(start, start + 2)], [0x20, 1]);
    const guard = start + 24;
    assert.equal(source.code[guard], 4);
    assert.ok([0x40, 0x7f].includes(source.code[guard + 1]));
    hints.add(guard);
    heaps.add(guard + (source.code[guard + 1] === 0x7f ? 3 : 28));
  }
  assert.equal(result.relocs.length, source.relocs.length);
  for (const [i, {offset, ...target}] of result.relocs.entries()) {
    const {offset:old, ...prior} = source.relocs[i];
    assert.deepEqual(target, prior);
    const hint = target.kind === 'hint';
    const moved = hint ? hints.has(old) : target.kind === 'heap' && heaps.delete(old);
    assert.equal(offset, old - (moved ? 6 : 0));
    const width = hint ? 1 : 5;
    assert.deepEqual(result.code.slice(offset, offset + width), source.code.slice(old, old + width));
  }
  assert.equal(heaps.size, 0);
}

// Guard entry includes slow accesses. Observe actual helper calls in a
// separate bin so a fallback cannot pass as successful RAM execution.
function mark(fragment, offsets, ptr) {
  const sites = offsets.map((offset, i) => ({offset, address:ptr + i * 8}));
  for (const r of fragment.relocs) if (r.kind === 'import') {
    assert.equal(fragment.code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:ptr + 16});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

export async function checkBias({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(researchWorkerPath));
  const bias = new RegionWorker(module, 'bias');
  const endian = lowerEndian(module);
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(directWorkerPath)));
  const ptr = core.module._malloc(24) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const input = new Uint32Array(248);
  input[3] = scratch;
  input[4] = 0xfedcba98;
  input[7] = scratch + 32;
  input[37] = 0x2032;
  input.set([0x7fff8001, 0x01234567, 0xfedcba98, 0x80000000], 176);
  const bytes = new DataView(input.buffer, 176 * 4);
  let cases = 0, comparisons = 0, visits = 0, helpers = 0, composed = 0;

  async function prepare(name, words, count = 2) {
    const job = await translate(words.map(n => n >>> 0));
    assert.ok(job.packet && job.fragment, name);
    const [source] = claimEntries([job.fragment]);
    const batched = batch.lower(source);
    const handles = [];
    for (const [stage, body] of [['cpp', source], ['batch', batched]]) {
      if (stage === 'batch' && body === source) continue;
      const add = (fragment, variant) => handles.push({stage, variant, handle:cppRegion(fragment)});
      add(body, 'control');
      const original = structuredClone(body);
      const {fragment, stats} = bias.run(body);
      assert.deepEqual(body, original, name);
      assert.equal(stats?.biases ?? 0, count, name);
      if (!count) {
        assert.equal(fragment, body, name);
        continue;
      }
      const offsets = stats.biasSites;
      assert.equal(offsets.length, count, name);
      assert.ok(offsets.every((at, i) => Number.isInteger(at) && (!i || at > offsets[i - 1])));
      checkLayout(body, fragment, offsets);
      add(fragment, 'bias');
      add(mark(fragment, offsets, ptr), 'marked');
      const result = endian(fragment, 'both');
      assert.ok(result.loads + result.others >= count, name);
      add(result.fragment, 'composed');
    }

    return (steps, {regs = {}, start = 0, budget = 100, hits = [1, 1], calls = 0, status = 0} = {}) => {
      const initial = Object.assign(input.slice(), regs);
      const reset = () => {
        core.loadState(initial, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(), Number(status === 3 && i === steps - 1), name);
      const expected = snapshot();
      let fields;
      for (const {handle, stage, variant} of handles) {
        reset();
        const counters = new BigUint64Array(core.module.HEAPU8.buffer, ptr, 3);
        counters.fill(0n);
        const label = [name, cases, stage, variant, start, budget].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        const raw = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
        if (!fields) fields = raw.slice();
        else assert.deepEqual(raw, fields, label);
        const wanted = variant === 'marked' ? [...hits, calls].map(BigInt) : [0n, 0n, 0n];
        assert.deepEqual([...counters], wanted, label);
        visits += Number(counters[0] + counters[1]);
        helpers += Number(counters[2]);
        if (variant === 'composed') ++composed;
        ++comparisons;
      }
      ++cases;
      return expected;
    };
  }

  try {
    const {lwz, b, beq} = asm;
    const exit = pc + 256;
    const mem = (op, r, a, d = 0) => (op << 26) | (r << 21) | (a << 16) | (d & 0xffff);
    const stw = (r, a, d) => mem(36, r, a, d);
    const narrow = await prepare('other widths', [mem(34, 4, 3), mem(40, 5, 3, 2), b(pc + 8, exit)], 0);
    narrow(3);

    // Both displacement limits, overlapping words and both MEM1 aliases.
    // Keep unaligned writes in the cached view to avoid the known
    // cache-inhibited store discrepancy in the original C++ translation.
    const copy = await prepare('copy', [lwz(0, 3, -32768), stw(0, 7, 32767), b(pc + 8, exit)]);
    const run = (from, to, calls = 0) =>
      copy(3, {regs:{3:from + 32768, 7:to - 32767}, calls, budget:1});
    for (let low = 0; low < 4; ++low) {
      const state = run(alias + low, scratch + low + 1);
      assert.equal(state[0], bytes.getUint32(low));
      assert.equal(new DataView(state.buffer, 176 * 4).getUint32(low + 1), state[0]);
    }
    assert.equal(run(scratch, alias + 4)[177], input[176]);
    assert.equal(run(unmapped, scratch + 4, 1)[177], 0);
    assert.equal(run(scratch, unmapped, 1)[176], input[176]);
    run(unmapped, unmapped + 4, 2);

    // The source of a store may alias its address register. Read the
    // new value through the other mapping in the same block.
    const reload = await prepare('reload', [stw(3, 3, -4), lwz(9, 7, 0), b(pc + 8, exit)]);
    assert.equal(reload(3, {regs:{3:scratch + 4, 7:alias}})[9], scratch + 4);

    // Cross bit 31 in the address addition and check every byte from
    // the last complete word through the first address outside MEM1.
    const edge = await prepare('edges', [lwz(0, 3, 32767), lwz(31, 7, -4), b(pc + 8, exit)]);
    const ram = core.ram();
    const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
    for (const base of [0x80000000, 0xc0000000]) {
      const end = base + ram.length;
      for (const at of [64, ram.length - 4, ram.length - 3, ram.length - 2, ram.length - 1, ram.length]) {
        const direct = at <= ram.length - 4;
        const state = edge(3, {regs:{3:base + at - 32767, 7:end}, calls:Number(!direct)});
        if (direct) assert.equal(state[0], view.getUint32(at));
        assert.equal(state[31], view.getUint32(ram.length - 4));
      }
    }

    const branch = await prepare('split', [lwz(4, 3, 0), beq(pc + 4, exit), stw(4, 7), b(pc + 12, exit)]);
    assert.equal(branch(2, {budget:2, hits:[1, 0]})[47], pc + 8);
    assert.equal(branch(2, {regs:{32:0x20000000}, hits:[1, 0]})[47], exit);
    assert.equal(branch(4, {budget:3})[184], input[176]);
    // The snapshot exposes RAM as host words. Read the stored register in guest byte order.
    const stored = state => new DataView(state.buffer, state.byteOffset + 184 * 4).getUint32(0);
    assert.equal(stored(branch(2, {start:8, hits:[0, 1]})), input[4]);
    branch(2, {start:8, regs:{7:unmapped}, hits:[0, 1], calls:1});
    branch(0, {start:4, hits:[0, 0], status:1});

    // A fault between two word accesses keeps the first store visible
    // and skips both the second guard and its load.
    const fault = await prepare('alignment', [stw(4, 7), mem(50, 1, 3), lwz(0, 3, 0), b(pc + 12, exit)]);
    const stopped = fault(2, {regs:{3:scratch + 1}, hits:[1, 0], calls:1, status:3});
    assert.equal(stored(stopped), input[4]);
    assert.equal(stopped[240], pc + 4);
    assert.equal(stopped[242], scratch + 1);
    fault(4);

    assert.ok(visits && helpers && composed && batch.report().changed);
    console.log('Dolphin word guard bias comparisons', {fprf, cases, comparisons, visits,
      helpers, composed, batched:batch.report().changed});
  } finally {
    core.module._free(ptr);
  }
}
