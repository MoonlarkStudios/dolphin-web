// SPDX-License-Identifier: GPL-2.0-or-later
// Compare full interpreter state, including both raw halves of every FPR.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {bindEndian, lowerEndian} from './endian.js';
import {RegionWorker} from './lower.js';
import {BatchPipeline} from './pipeline.js';
import {directWorkerPath} from './routes.mjs';

const scratch = 0x8010_0000;
const alias = 0xc010_0000;
const slots = 7; // Up to four lane sites, then loads, other swaps and helpers.
const sentinels = Uint32Array.from({length:128}, (_, i) => 0x5a000000 + i * 0x10101);

function checkPair(state, fpr, bits) {
  const view = new DataView(state.buffer, (48 + 4 * fpr) * 4);
  assert.equal(view.getBigUint64(0, true), bits);
  assert.equal(view.getBigUint64(8, true), bits);
}

function checkUntouched(state, fpr) {
  const at = 4 * fpr;
  assert.deepEqual(state.slice(48 + at, 52 + at), sentinels.slice(at, at + 4));
}

// Rebase probes only after both passes. The endian worker adds ten setup
// bytes and reports its sites in final body coordinates.
function instrument(fragment, ptr, offsets, pairs, endian) {
  const sites = [];
  const mark = (offset, slot) => sites.push({offset, address:ptr + 8 * slot});
  const shifts = [];
  if (endian) {
    for (const offset of endian.loads) {
      mark(offset, 4);
      shifts.push([offset, 7]);
    }
    for (const offset of endian.others) {
      mark(offset, 5);
      shifts.push([offset, 11]);
    }
    shifts.sort(([a], [b]) => a - b);
  }
  for (const [i, at] of offsets.entries()) {
    let offset = at + (endian ? 10 : 0);
    for (const [site, saved] of shifts) if (site < offset) offset -= saved;
    const [fpr, local] = pairs[i];
    const lo = 160 + 16 * fpr;
    assert.deepEqual([...fragment.code.subarray(offset, offset + 11)],
      [0x20, 0, 0x20, local, 0xfd, 0x14, 0xfd, 0x0b, 3, 0x80 | (lo & 127), lo >> 7]);
    mark(offset, i);
  }
  for (const r of fragment.relocs) {
    if (r.kind !== 'import') continue;
    assert.equal(fragment.code[r.offset - 1], 0x10);
    mark(r.offset - 1, 6);
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

export async function checkLanes({core, pc, asm, base, translate, claimEntries, cppRegion,
    snapshot, fprf, worker}) {
  const lanes = new RegionWorker(worker, 'lanes');
  const endian = lowerEndian(worker);
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(directWorkerPath)));
  const ptr = core.module._malloc(8 * slots) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const reached = {cpp:{lanes:0, composed:0}, batch:{lanes:0, composed:0}};
  let cases = 0, comparisons = 0, helpers = 0, live = 0;

  async function prepare(name, words, pairs, swaps = [0, 0]) {
    const job = await translate(words.map(n => n >>> 0));
    assert.ok(job.packet && job.fragment, name);
    const [source] = claimEntries([job.fragment]);
    const batched = batch.lower(source);
    const handles = [];
    for (const [stage, body] of [['cpp', source], ['batch', batched]]) {
      if (stage === 'batch' && body === source) continue;
      const add = (fragment, probe) => handles.push({handle:cppRegion(fragment), stage, probe});
      add(body);
      const original = structuredClone(body);
      const {fragment, stats} = lanes.run(body);
      assert.deepEqual(body, original, name);
      assert.equal(stats?.lanes ?? 0, pairs.length, name);
      if (!pairs.length) {
        assert.equal(fragment, body, name);
        continue;
      }
      const offsets = stats.laneSites;
      assert.equal(offsets.length, pairs.length, name);
      assert.ok(offsets.length <= 4 && offsets.every((at, i) => !i || at > offsets[i - 1]));
      assert.equal(body.code.length - fragment.code.length, 5 * pairs.length, name);
      assert.deepEqual(fragment.entries, body.entries);
      assert.deepEqual(fragment.heapBases, body.heapBases);
      assert.equal(fragment.relocs.length, body.relocs.length);
      for (const [i, {offset, ...target}] of fragment.relocs.entries()) {
        const {offset:old, ...prior} = body.relocs[i];
        assert.deepEqual(target, prior);
        assert.equal(old - offset, 5 * offsets.filter(at => at < offset).length);
        const width = target.kind === 'hint' ? 1 : 5;
        assert.deepEqual(fragment.code.slice(offset, offset + width), body.code.slice(old, old + width));
      }
      add(fragment);
      add(instrument(fragment, ptr, offsets, pairs), 'lanes');
      const result = endian(fragment, 'both');
      assert.deepEqual([result.loads, result.others], swaps, name);
      if (swaps[0] + swaps[1]) {
        add(result.fragment);
        add(instrument(result.fragment, ptr, offsets, pairs, result.sites), 'composed');
        // Independently exercise the live diagnostic, which marks the first
        // store before lowering reversals. Each mixed fixture begins with
        // an lfs whose first reversal and first store share the same guard.
        const direct = {entry:pc+256,entries:[pc+256]};
        const adapter = bindEndian({HEAPU8:core.module.HEAPU8,_malloc:n => {
          assert.equal(n,16);
          return ptr;
        }},worker,'H',instrumentSites,direct.entry,'lanes');
        const [protectedOwner, marked] = adapter.lower([direct,body]);
        assert.equal(protectedOwner,direct);
        const report = adapter.report();
        assert.deepEqual([report.lanes,report.loads,report.others],[pairs.length,...swaps]);
        add(marked,'live');
      } else assert.equal(result.fragment, fragment, name);
    }

    return (steps, counts, {start = 0, budget = 100, regs = {}, bits = 0x3fc00000,
        x = 1.5, y = -2, status = 0, calls = 0, loads = 0, others = 0} = {}) => {
      assert.equal(counts.length, pairs.length, name);
      const state = new Uint32Array(248);
      state[3] = scratch;
      state[7] = scratch + 32;
      state[9] = alias + 32;
      state[35] = 3;
      state[37] = 0x2032;
      state.set(sentinels, 48);
      const view = new DataView(state.buffer);
      view.setFloat64(56 * 4, x, true);
      view.setFloat64(58 * 4, 4, true);
      view.setFloat64(60 * 4, y, true);
      view.setFloat64(62 * 4, 5, true);
      view.setUint32(176 * 4, bits);
      view.setUint32(177 * 4, 0x80000000);
      view.setUint32(178 * 4, 0xc0200000);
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
      for (const {handle, stage, probe} of handles) {
        reset();
        const hits = new BigUint64Array(core.module.HEAPU8.buffer, ptr, slots);
        hits.fill(0n);
        const label = [name, cases, stage, handle, probe, start, budget].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        const raw = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
        if (!fields) fields = raw.slice();
        else assert.deepEqual(raw, fields, label);
        const wanted = new BigUint64Array(slots);
        if (probe === 'live') {
          wanted.fill(BigInt(counts[0]),0,2);
          live += Number(hits[0]);
        } else if (probe) {
          wanted.set(counts.map(BigInt));
          wanted[6] = BigInt(calls);
          if (probe === 'composed') wanted.set([BigInt(loads), BigInt(others)], 4);
        }
        assert.deepEqual(hits, wanted, label);
        if (probe && probe !== 'live') {
          reached[stage][probe] += Number(hits[0] + hits[1] + hits[2] + hits[3]);
          helpers += Number(hits[6]);
        }
        ++comparisons;
      }
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, bc, beq} = asm;
    const exit = pc + 256;
    const memory = (op, f, a) => (op << 26) | (f << 21) | (a << 16);
    const add = (op, f) => (op << 26) | (f << 21) | (2 << 16) | (3 << 11) | (21 << 1);
    // Raw bit patterns keep signed zero and NaN payloads out of JS
    // floating point conversions. Only the first (RAM) arm should fire.
    const load = await prepare('lfs', [memory(48, 0, 3), b(pc + 4, exit)], [[0, 6], [0, 6]], [2, 0]);
    for (const [bits, expected] of [
      [0, 0n], [0x80000000, 0x8000000000000000n], [1, 0x36a0000000000000n],
      [0x3fc00000, 0x3ff8000000000000n], [0x7f800000, 0x7ff0000000000000n],
      [0x7fc12345, 0x7ff82468a0000000n], [0xffa54321, 0xfff4a86420000000n]
    ]) for (const addr of [scratch, alias]) {
      const state = load(2, [1, 0], {bits, regs:{3:addr}, budget:1, loads:1});
      checkPair(state, 0, expected);
      checkUntouched(state, 1);
    }
    load(2, [0, 0], {regs:{3:0x00100000}, calls:1});
    load(0, [0, 0], {regs:{37:0x32}, status:1});
    load(0, [0, 0], {regs:{37:0x2033}, status:4});

    // One pair must suffice. The destination aliases its first operand.
    const sum = await prepare('fadds', [add(59, 2), b(pc + 4, exit)], [[2, 40]]);
    checkPair(sum(2, [1]), 2, 0xbfe0000000000000n);
    checkPair(sum(2, [1], {x:-0, y:-0}), 2, 0x8000000000000000n);
    sum(2, [0], {x:Infinity, y:-Infinity, calls:1});
    const frsp = (63 << 26) | (31 << 21) | (2 << 11) | (12 << 1);
    const round = await prepare('frsp', [frsp, b(pc + 4, exit)], [[31, 41]]);
    const rounded = round(2, [1], {x:1 + 2 ** -24});
    checkPair(rounded, 31, 0x3ff0000000000000n);
    checkUntouched(rounded, 30);
    round(2, [0], {x:Infinity, calls:1});

    // The first lfs writes f31. Its stfs is immediately visible through
    // the uncached alias on the second load, including on a cold entry.
    const loop = await prepare('alias loop', [addi(8, 8, 1), beq(pc + 4, exit),
      memory(48, 31, 3), memory(52, 31, 7), memory(48, 30, 9), addi(3, 3, 4), bc(16, 0, pc + 24, pc + 8)],
      [[31, 6], [31, 6], [30, 6], [30, 6]], [4, 3]);
    const none = [0, 0, 0, 0];
    checkPair(loop(17, [3, 0, 3, 0], {loads:6, others:3}), 30, 0xc004000000000000n);
    loop(2, none, {budget:2});
    loop(2, none, {regs:{32:0x20000000}});
    loop(2, none, {regs:{37:0x32}, status:1});
    loop(5, [1, 0, 1, 0], {start:8, budget:1, loads:2, others:1});
    loop(7, [1, 0, 0, 0], {regs:{9:0x00100000, 35:1}, loads:1, others:1, calls:1});
    for (const reg of [7, 9]) {
      const fault = loop(reg === 7 ? 4 : 5, [1, 0, 0, 0], {regs:{[reg]:scratch + 33},
        status:3, calls:1, loads:1, others:Number(reg === 9)});
      assert.equal(fault[240], pc + (reg === 7 ? 12 : 16));
      assert.equal(fault[242], scratch + 33);
      checkPair(fault, 31, 0x3ff8000000000000n);
      checkUntouched(fault, 30);
    }

    // A double result writes only lane zero. A paired add writes two
    // different values. Neither can be replaced by a duplicated result.
    const distinct = await prepare('distinct lanes', [add(63, 1), add(4, 4), b(pc + 8, exit)], []);
    const result = distinct(3, []);
    assert.deepEqual(result.slice(54, 56), sentinels.slice(6, 8));
    assert.notDeepEqual(result.slice(64, 66), result.slice(66, 68));
    assert.ok(helpers && live && Object.values(reached).every(stage => stage.lanes && stage.composed));
    console.log('Dolphin lane comparisons', {fprf, cases, comparisons, reached, helpers, live, batched:batch.report().changed});
  } finally {
    core.module._free(ptr);
  }
}
