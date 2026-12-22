// SPDX-License-Identifier: GPL-2.0-or-later
// A single linked fragment with two stores, two entries and four scalar runs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {directWorkerPath} from './routes.mjs';
import {scalarBatchBinder} from './scalar-prefix.js';

const scratch = 0x8010_0000;
const fi = 0x20000, fr = 0x40000;
const load = (t, a) => (48 << 26) | (t << 21) | (a << 16);
const store = (s, a) => (52 << 26) | (s << 21) | (a << 16);
const math = (xo, t, a, b, c = 0) => (59 << 26) | (t << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1);

function initial(regs) {
  const input = new Uint32Array(248);
  input.set([scratch, scratch, scratch + 4, scratch + 8, scratch + 8], 3);
  input[32] = 0x2a058741;
  input[36] = fi | fr;
  input[37] = 0x2032;
  Object.assign(input, regs);
  const data = new DataView(input.buffer);
  const fp = {0:1, 1:1, 2:2 ** -25, 3:2, 10:7};
  for (let i = 0; i < 32; ++i) {
    data.setFloat64(192 + 16 * i, fp[i] ?? i + 1, true);
    data.setFloat64(200 + 16 * i, -1000 - i, true);
  }
  [-31, 4, -99].forEach((value, i) => data.setFloat32(704 + 4 * i, value));
  return input;
}

// Counter slots always refer to the original runs, including when B or C
// installs only two. Check code offsets independently of guest order.
function mark({fragment, sites}, pc, ptr, selected) {
  const runs = [[pc, 0, 2, 0, 1, 1], [pc, 3, 4, 2, 0, 1],
    [pc + 32, 0, 2, 0, 0, 1], [pc + 32, 3, 3, 1, 0, 1]];
  const actual = [], markers = [];
  let end = 0;
  for (const site of sites) {
    const {index, length, loads, fused, overwritten, start, hot, fallback, resume} = site;
    const i = runs.findIndex(([entry, at]) => entry === site.pc && at === index);
    assert.deepEqual([site.pc, index, length, loads, fused, overwritten], runs[i]);
    assert.ok(end <= start && start < hot && hot < fallback && fallback < resume && resume < fragment.code.length);
    end = resume;
    actual.push(i);
    markers.push({offset:hot, address:ptr + 16 * i}, {offset:fallback, address:ptr + 16 * i + 8});
  }
  assert.deepEqual(actual.sort(), selected);
  return instrumentSites({...fragment, sites:markers});
}

export async function checkScalarBatch({core, pc, asm, translate, claimEntries, identity, regionHash,
    cppRegion, snapshot, fprf, worker}) {
  const host = {identity, regionHash, readWords:(at, n) => readWords(core, at, n)};
  const lowering = new WebAssembly.Module(readFileSync(directWorkerPath));
  // The fused result is overwritten but its FI survives. Each store feeds
  // the next load, and the second entry consumes the first entry's f10.
  const words = [
    math(29, 8, 0, 2, 1), math(21, 8, 8, 3), store(8, 3),
    load(9, 4), math(21, 10, 9, 3), load(11, 5), math(21, 10, 10, 11), asm.b(pc + 28, pc + 32),
    math(21, 12, 10, 3), math(20, 12, 12, 3), store(12, 6),
    load(13, 7), math(21, 14, 13, 3), math(20, 14, 14, 3), asm.b(pc + 56, pc + 2048)
  ].map(w => w >>> 0);
  const job = await translate(words);
  assert.ok(job.packet && job.fragment);
  const [owner] = claimEntries([job.fragment]);
  assert.deepEqual(owner.entries, [pc, pc + 32]);
  const lowered = new BatchPipeline(lowering).lower(owner);
  const original = structuredClone({owner, lowered});
  const ptr = core.module._malloc(64) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const handles = [];
  try {
    for (const [stage, body] of [['cpp', owner], ['batch', lowered]]) {
      const bind = id => scalarBatchBinder(worker, host, lowering, id)(job, words)?.(owner, body) ?? null;
      const arms = {B:bind('B'), C:bind('C'), D:bind('D')};
      assert.deepEqual(bind('H'), arms.D);
      if (fprf) {
        assert.deepEqual(arms, {B:null, C:null, D:null});
        continue;
      }
      handles.push({stage, handle:cppRegion(body)});
      for (const [id, result] of Object.entries(arms)) {
        const selected = {B:[0, 2], C:[1, 3], D:[0, 1, 2, 3]}[id];
        assert.ok(result, stage + id);
        assert.deepEqual(result.fragment.entries, body.entries);
        const marked = mark(result, pc, ptr, selected);
        handles.push({stage:stage + id, handle:cppRegion(result.fragment)},
          {stage:stage + id + ' marked', handle:cppRegion(marked), selected});
      }
    }
    assert.deepEqual({owner, lowered}, original);
    if (fprf) return;
    const memory = new Uint8Array(core.ram().length);
    let cases = 0;
    function check({regs, from = 0, budget = 100, fault, miss} = {}) {
      const input = initial(regs);
      const reset = () => {
        core.loadState(input, pc + 4 * from);
        core.setDowncount(budget);
      };
      const last = fault ?? (!from && budget === 1 ? 7 : 14);
      reset();
      for (let i = from; i <= last; ++i) assert.equal(core.interpretOne(), Number(i === fault));
      const expected = snapshot();
      memory.set(core.ram());
      if (fault !== undefined) assert.equal(expected[240], pc + 4 * fault);
      assert.equal(expected[36] & (fi | fr), from ? fi | fr : fi);
      const data = new DataView(expected.buffer, expected.byteOffset);
      assert.equal(data.getFloat32(704), from ? -31 : 3);
      assert.equal(data.getFloat32(712), last <= 10 ? -99 : from ? 7 : 9);
      const reg = last === 14 ? 14 : 10;
      for (const lane of [0, 8])
        assert.equal(data.getFloat64(192 + 16 * reg + lane, true), from ? 7 : fault === 5 ? 5 : 9);
      for (const {handle, stage, selected = []} of handles) {
        const label = stage + ' case ' + cases;
        reset();
        const counters = new BigUint64Array(core.module.HEAPU8.buffer, ptr, 8);
        counters.fill(0n);
        assert.equal(core.runRegion(handle), fault === undefined ? 0 : 3, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.equal(Buffer.compare(core.ram(), memory), 0, 'MEM1 ' + label);
        const counts = [0, 3, 8, 11].flatMap((at, i) => {
          const reached = selected.includes(i) && from <= at && at <= last;
          return [Number(reached && miss !== i), Number(reached && miss === i)];
        });
        assert.deepEqual(Array.from(counters, Number), counts, label);
      }
      ++cases;
    }
    check();
    check({regs:{4:0xc0100000}, miss:1}); // Uncached alias, then hot again.
    check({regs:{7:0xc0100008}, miss:3});
    check({regs:{5:scratch + 5}, fault:5, miss:1}); // f10 and earlier store committed.
    check({regs:{6:scratch + 9}, fault:10});
    check({budget:1});
    check({from:8, budget:1});
    console.log('Dolphin scalar batch comparisons', {cases, comparisons:cases * handles.length});
  } finally {
    core.module._free(ptr);
  }
}
