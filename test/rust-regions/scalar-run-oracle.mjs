// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic PowerPC programs. Only the selected scalar interval is replaced.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {directWorkerPath} from './routes.mjs';
import {scalarRunBinder} from './scalar-prefix.js';

const scratch = 0x8010_0000;
const fi = 0x20000, fr = 0x40000;
const stateBytes = 4512, ramBytes = 256;
const imageBytes = stateBytes + ramBytes;
const load = (t, a, d = 0) => (48 << 26) | (t << 21) | (a << 16) | (d & 65535);
const store = (s, a) => (52 << 26) | (s << 21) | (a << 16);
const math = (xo, t, a, b, c = 0) => (59 << 26) | (t << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1);
const add = (t, a, b) => math(21, t, a, b);
const sub = (t, a, b) => math(20, t, a, b);
const mul = (t, a, c) => math(25, t, a, 0, c);
const fused = (xo, t, a, c, b) => math(xo, t, a, b, c);
const single = bits => new Float32Array(Uint32Array.of(bits).buffer)[0];

function initial({regs = {}, fp = {}, values = [], fpscr = fi | fr, msr = 0x2032}) {
  const state = new Uint32Array(248);
  for (let i = 0; i < 5; ++i) state[3 + i] = scratch + 4 * i;
  state[32] = 0x2a058741;
  state[36] = fpscr;
  state[37] = msr;
  Object.assign(state, regs);
  const data = new DataView(state.buffer);
  for (let i = 0; i < 32; ++i) {
    // Poison the unused lane independently from the incoming scalar.
    data.setFloat64(192 + 16 * i, fp[i] ?? i + 1, true);
    data.setFloat64(200 + 16 * i, -1000 - i, true);
  }
  for (let i = 0; i < 64; ++i) data.setFloat32(704 + 4 * i, values[i] ?? i + 1);
  return state;
}

function verifyPair(state, reg, value) {
  const data = new DataView(state.buffer, 192 + 16 * reg);
  for (const lane of [0, 8]) assert.equal(data.getFloat64(lane, true), value);
}

// An interior prefix can already have changed guest registers or RAM.
// Snapshot both at interval entry and again immediately before fallback.
function instrument({fragment, start, hot, fallback, resume}, ptr, ram) {
  assert.ok(start < hot && hot < fallback && fallback < resume && resume < fragment.code.length);
  const constant = n => [65, 128 | (n & 127), 128 | (n >>> 7 & 127),
    128 | (n >>> 14 & 127), 128 | (n >>> 21 & 127), (n >> 28) & 127];
  const copy = (dst, src, n) => [...constant(dst), ...src, ...constant(n), 0xfc, 10, 0, 0];
  let result = fragment;
  for (const [index, offset] of [resume, fallback, hot, start].entries()) {
    const dest = ptr + 32 + (index === 1 ? imageBytes : 0);
    const init = index === 1 || index === 3 ?
      [...copy(dest, [0x20, 0], stateBytes), ...copy(dest + stateBytes, constant(ram), ramBytes)] : undefined;
    result = instrumentSites({...result, sites:[{offset, address:ptr + 8 * index}]}, {init});
  }
  return result;
}

function checkSource(core, bind, job, words, owner, lowered, compile, plain, combined) {
  // The first load belongs to the untouched prefix. Corrupt a RAM
  // relocation on the load after the selected multiply instead.
  const heap = f => f.relocs.find(r =>
    r.name === 'ram_base' && r.offset > f.relocs.find(site => site.name === 'fp').offset);
  for (const damage of [
    f => { f.relocs.find(r => r.name === 'fp').name = 'interpret'; },
    f => { heap(f).offset++; },
    f => { heap(f).name = 'l1_base'; },
    f => { f.relocs = f.relocs.filter(r => r.kind !== 'heap'); },
    f => { f.code[f.relocs.find(r => r.name === 'fp').offset - 1] ^= 1; }
  ]) {
    const changed = structuredClone(job);
    damage(changed.fragment);
    assert.equal(bind(changed, words)?.(changed.fragment) ?? null, null);
  }
  for (const index of [15, 27]) {
    const packet = job.packet.slice();
    packet[index]++;
    assert.equal(bind({...job, packet}, words)?.(owner) ?? null, null);
  }
  assert.equal(compile({...owner, entries:[]}), null);
  const wrong = {...lowered, code:lowered.code.slice()};
  wrong.code[lowered.relocs.find(r => r.name === 'fp').offset - 1] ^= 1;
  assert.equal(compile(owner, wrong), null);
  const ram = core.ram();
  for (const i of [0, 1, words.length - 1]) {
    const at = job.entry - 0x80000000 + 4 * i;
    ram[at] ^= 1;
    try {
      assert.equal(compile(owner), null);
      assert.equal(compile(owner, lowered), null);
    } finally {
      ram[at] ^= 1;
    }
  }
  assert.deepEqual(compile(owner), plain);
  assert.deepEqual(compile(owner, lowered), combined);
}

function checkFma(bind, job, words, plain) {
  // Mutate before binding. A stale-owner refusal after binding would
  // not exercise the scanner's call sites or the binder's import names.
  const copy = structuredClone(job);
  assert.deepEqual(bind(copy, words)(copy.fragment), plain);
  const imported = (f, name) => f.relocs.find(r => r.kind === 'import' && r.name === name);
  for (const [label, damage] of [
    ['absent', (f, call) => { f.relocs = f.relocs.filter(r => r !== call); }],
    ['moved', (f, call) => { ++call.offset; }],
    ['misnamed', (f, call) => { call.name = 'fp'; }],
    ['duplicate', (f, call) => { f.relocs.push({...call}); }],
    ['swapped', (f, call) => {
      const fp = imported(f, 'fp');
      [call.offset, fp.offset] = [fp.offset, call.offset];
    }],
    ['wrong operation', (f, call) => {
      // Last argument is 2 for add, 3 for subtract.
      assert.equal(f.code[call.offset - 3], 0x41);
      assert.ok([2, 3].includes(f.code[call.offset - 2]));
      f.code[call.offset - 2] ^= 1;
    }]
  ]) {
    const changed = structuredClone(job);
    const {fragment} = changed;
    const call = imported(fragment, 'fma');
    assert.ok(call);
    damage(fragment, call);
    const compile = bind(changed, words);
    assert.ok(compile, label);
    assert.equal(compile(fragment), null, 'fma ' + label);
  }
}

export async function checkScalarRun({core, pc, asm, base, translate, claimEntries, identity, regionHash,
    cppRegion, snapshot, fprf, worker}) {
  const host = {identity, regionHash, readWords:(at, n) => readWords(core, at, n)};
  const lowering = new WebAssembly.Module(readFileSync(directWorkerPath));
  const batch = new BatchPipeline(lowering);
  const ptr = core.module._malloc(32 + 2 * imageBytes) >>> 0;
  assert.ok(ptr && ptr % 8 === 0 && base);
  const ram = core.ram().byteOffset + (scratch & 0x01ff_ffff);
  const memory = new Uint8Array(core.ram().length);
  const stats = {programs:0, refused:0, changedBatch:0, cases:0, comparisons:0, hits:0, misses:0, gated:0};

  async function program(name, ops, {before = [], after = [], secondary = false, reject = false,
      verifyFma = false} = {}) {
    const entry = secondary ? pc + 4 : pc;
    const branch = entry + 4 * (before.length + ops.length + after.length);
    const words = [...(secondary ? [asm.b(pc, entry)] : []), ...before, ...ops, ...after,
      asm.b(branch, pc + 2048)].map(w => w >>> 0);
    const job = await translate(words);
    assert.ok(job.packet && job.fragment, name);
    const [owner] = claimEntries([job.fragment]);
    assert.equal(owner.entries.indexOf(entry), Number(secondary), name);
    const lowered = batch.lower(owner);
    const bind = scalarRunBinder(worker, host, entry, lowering, before.length, ops.length);
    const compile = bind(job, words);
    const plain = compile?.(owner) ?? null;
    const combined = compile?.(owner, lowered) ?? null;
    if (reject || fprf) {
      assert.equal(plain, null, name);
      assert.equal(combined, null, name);
      ++stats.refused;
      return;
    }
    assert.ok(plain && combined, name);
    if (!stats.programs) checkSource(core, bind, job, words, owner, lowered, compile, plain, combined);
    if (verifyFma) checkFma(bind, job, words, plain);
    assert.deepEqual(combined.fragment.code.slice(combined.start, combined.fallback),
      plain.fragment.code.slice(plain.start, plain.fallback), name);
    const handles = [];
    for (const [stage, body, arm] of [['cpp', owner, plain], ['batch', lowered, combined]]) {
      assert.deepEqual(arm.fragment.entries, body.entries);
      handles.push({stage, handle:cppRegion(body)}, {stage, handle:cppRegion(arm.fragment)},
        {stage, handle:cppRegion(instrument(arm, ptr, ram)), marked:true});
    }
    ++stats.programs;
    stats.changedBatch += Number(owner !== lowered);

    return (options = {}) => {
      const {start = entry, budget = 1, miss = false, fault, status = fault === undefined ? 0 : 3} = options;
      const input = initial(options);
      const reset = () => {
        core.loadState(input, start);
        core.setDowncount(budget);
      };
      const gated = status === 1 || status === 4;
      const exhausted = start !== entry && budget <= 1;
      const reached = !gated && !exhausted && (fault === undefined || fault >= before.length);
      const resumed = reached && (fault === undefined || fault >= before.length + ops.length);
      reset();
      if (!gated) {
        const last = fault === undefined ? branch : entry + 4 * fault;
        for (let at = start; at <= (exhausted ? pc : last); at += 4)
          assert.equal(core.interpretOne(), Number(fault !== undefined && at === last), name);
      }
      const expected = snapshot();
      memory.set(core.ram());
      if (fault !== undefined) assert.equal(expected[240], entry + 4 * fault, name);
      for (const [i, {stage, handle, marked}] of handles.entries()) {
        reset();
        const label = [name, stats.cases, stage, i].join(' ');
        const buffer = core.module.HEAPU8.buffer;
        const counters = new BigUint64Array(buffer, ptr, 4);
        counters.fill(0n);
        const image = at => new Uint8Array(buffer, ptr + 32 + at * imageBytes, imageBytes);
        image(0).fill(0xaa);
        image(1).fill(0x55);
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.equal(Buffer.compare(core.ram(), memory), 0, 'MEM1 ' + label);
        const counts = marked && reached ? [Number(resumed), Number(miss), Number(!miss), 1] : [0, 0, 0, 0];
        assert.deepEqual(Array.from(counters, Number), counts, label);
        if (marked && reached && miss) assert.deepEqual(image(1), image(0), 'Effect before fallback ' + label);
        ++stats.comparisons;
      }
      ++stats.cases;
      if (!reached) ++stats.gated;
      else if (miss) ++stats.misses;
      else ++stats.hits;
      return expected;
    };
  }

  try {
    await fixtures(program, pc, asm, fprf);
    if (!fprf) assert.ok(stats.changedBatch && stats.hits && stats.misses && stats.gated);
    console.log('Dolphin scalar run comparisons', {fprf, ...stats});
  } finally {
    core.module._free(ptr);
  }
}

async function fixtures(program, pc, asm, fprf) {
  const mixed = await program('interior', [load(1, 4), mul(2, 0, 1), load(3, 5), add(2, 2, 3)],
    {before:[load(0, 3)], after:[store(2, 6), asm.addi(9, 9, 1)]});
  if (!fprf) {
    const state = mixed();
    verifyPair(state, 2, 5);
    assert.equal(new DataView(state.buffer).getFloat32(704 + 12), 5);
    assert.equal(state[9], 1);
    mixed({msr:0x32, status:1});
    mixed({msr:0x2033, status:4});
    mixed({regs:{33:0x80000000}, status:1});
    for (const msr of [0x2132, 0x2832, 0x2932]) {
      mixed({msr});
      mixed({msr, fpscr:0x80, status:4});
    }
    mixed({regs:{4:0xc0100004}, miss:true});
    mixed({regs:{5:0x00100008}, miss:true});
    mixed({regs:{3:scratch + 1}, fault:0});
    // The load fault follows a successful product. Only the original
    // interval may publish that product and clear FI and FR.
    const partial = mixed({regs:{5:scratch + 9}, fault:3, miss:true});
    verifyPair(partial, 2, 2);
    assert.equal(partial[36] & (fi | fr), 0);
    assert.equal(partial[242], scratch + 9);
    assert.equal(partial[9], 0);
    mixed({regs:{6:scratch + 13}, fault:5});
    mixed({values:[1, 2, NaN], miss:true});
    mixed({values:[1, 2, 2 ** -149], miss:true});
  }

  const sum = await program('external operands', [sub(0, 0, 1), add(0, 0, 2)]);
  if (!fprf) {
    for (const fpscr of [0, fi, fr, fi | fr]) {
      const state = sum({fpscr, fp:{0:-0, 1:0, 2:-0}});
      verifyPair(state, 0, -0);
      assert.equal(state[36] & (fi | fr), fpscr);
    }
    verifyPair(sum({fp:{0:1 + 2 ** -52, 1:1, 2:0}, miss:true}), 0, 2 ** -52);
    for (const x of [2 ** -149, 2 ** -127, Number.MIN_VALUE, Infinity, -Infinity, NaN])
      sum({fp:{2:x}, miss:true});
    // Immediately below and exactly at the overflow midpoint.
    const max = single(0x7f7fffff);
    verifyPair(sum({fp:{0:max, 1:-(2 ** 102), 2:0}}), 0, max);
    sum({fp:{0:max, 1:-(2 ** 103), 2:0}, miss:true});
    sum({fp:{0:single(0x00800001), 1:single(0x00800000)}, miss:true});
    sum({fp:{0:2 ** 127, 1:-(2 ** 127)}, miss:true});
  }

  for (const xo of [28, 29, 30, 31]) {
    // Overwrite each source and also try an independent destination.
    for (const dest of [0, 14, 31, 5]) {
      const run = await program('fused ' + xo + '/' + dest, [fused(xo, dest, 0, 31, 14), add(7, dest, 1)],
        {verifyFma:dest === 0});
      if (fprf) continue;
      const state = run({fp:{0:2, 31:3, 14:4, 1:1}});
      const value = [2, 10, -2, -10][xo - 28];
      verifyPair(state, dest, value);
      verifyPair(state, 7, value + 1);
      assert.equal(state[36] & (fi | fr), xo === 29 ? 0 : fi | fr);
      if (dest !== 0) continue;
      run({fp:{0:-0, 31:1, 14:0}});
      run({fp:{0:1, 31:1, 14:xo % 2 ? -1 : 1}});
      run({fp:{0:1, 31:1, 14:xo % 2 ? 2 ** -24 : -(2 ** -24)}, miss:true});
      for (const reg of [0, 31, 14]) run({fp:{[reg]:1 + 2 ** -52}, miss:true});
      if (xo !== 29) continue;
      for (const [b, expected] of [[2 ** -25, fi], [2 ** -60, 0]]) {
        const result = run({fp:{0:1, 31:1, 14:b}});
        verifyPair(result, 0, 1);
        assert.equal(result[36] & (fi | fr), expected);
      }
      // Interpreter_FPUtils.h midpoint. Rounding to f64 and then f32
      // without inspecting the residual yields 0xbf55bf18 instead.
      const tie = run({fp:{0:single(0x42480000), 31:single(0xbc88cc38), 14:single(0x1b1c72a0)}, miss:true});
      verifyPair(tie, 0, single(0xbf55bf17));
    }
  }

  // Both products are overwritten. The final flag writer still owns FI/FR.
  const product = mul(2, 0, 1), madd = fused(29, 2, 0, 1, 31);
  for (const [first, last] of [[product, madd], [madd, product]]) {
    const run = await program('flag order', [first, last, sub(2, 0, 1)]);
    if (fprf) continue;
    const result = run({fp:{0:1, 1:1, 31:2 ** -25}});
    verifyPair(result, 2, 0);
    assert.equal(result[36] & (fi | fr), last === madd ? fi : 0);
    for (const fpscr of [0, 4]) {
      run({fpscr, fp:{0:2 ** -126, 1:1}});
      run({fpscr, fp:{0:2 ** -126, 1:1 - 2 ** -24}, miss:true});
      run({fpscr, fp:{0:2 ** -100, 1:2 ** -100}, miss:true});
      run({fpscr, fp:{0:2 ** 127, 1:2}, miss:true});
    }
  }

  // FI must survive a later load into the same destination, including
  // when the final load uses the lower end of a shared address range.
  const reload = await program('load after FI', [product, madd, load(2, 3, 4), load(3, 3)]);
  if (!fprf) {
    const fp = {0:1, 1:1, 31:2 ** -25};
    const state = reload({fp});
    verifyPair(state, 2, 2);
    verifyPair(state, 3, 1);
    assert.equal(state[36] & (fi | fr), fi);
    reload({fp, regs:{3:0x817ffffc}, miss:true});
  }

  const loads = [load(0, 3, -32768), load(1, 4, 32767), load(2, 5, -1), load(3, 6)];
  const four = await program('four bases', [...loads, mul(29, 0, 1), fused(29, 31, 2, 3, 29)]);
  if (!fprf) {
    const regs = {3:scratch + 32768, 4:scratch + 4 - 32767, 5:scratch + 9};
    verifyPair(four({regs}), 31, 14);
    four({regs:{...regs, 6:scratch}});
    four({regs:{...regs, 5:scratch + 10}, fault:2, miss:true});
  }

  const alternate = await program('secondary entry', [load(0, 3), load(1, 4), product, add(2, 2, 1)],
    {before:[asm.addi(3, 3, 4)], after:[store(2, 6)], secondary:true});
  if (!fprf) {
    for (const start of [pc, pc + 4]) for (const budget of [1, 2, 7, 8]) {
      const state = alternate({start, budget});
      const stopped = start === pc && budget === 1;
      assert.equal(state[47], stopped ? pc + 4 : pc + 2048);
      if (!stopped) verifyPair(state, 2, 6);
    }
    alternate({regs:{4:0xc0100004}, miss:true});
    alternate({regs:{4:scratch + 5}, fault:2, miss:true});
  }

  const long = Array(64).fill(add(0, 0, 1));
  const full = await program('limit', long);
  if (!fprf) verifyPair(full({budget:65}), 0, 129);
  for (const [name, words] of [
    ['too long', [...long, long[0]]],
    ['store inside', [product, store(2, 6), add(2, 2, 1)]],
    ['five bases', [...loads, load(4, 7), product, madd]],
    ['one arithmetic', [load(0, 3), product]],
    ['incompatible alignment', [load(0, 3), load(1, 3, 1), product, madd]]
  ]) await program(name, words, {reject:true});
}
