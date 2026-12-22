// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic programs only. The interpreter runs the original guest words.
// The compiler sees the same words after Dolphin has analyzed the block.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {pairedBinder, pairedCompiler} from './paired-body.js';
import {combinePaired, splitDispatch} from './fallback-layout.js';

const scratch = 0x8010_0000, alias = 0xc010_0000;
const stateBytes = 4480 + 8 * 4; // pinned PowerPCState through GQR7
const ramBytes = 256; // scratch window at oracle words 176..239
const d = (op, t, a, offset) => (op << 26) | (t << 21) | (a << 16) |
  (offset & (op === 56 || op === 60 ? 4095 : 65535));
const load = (t, offset = 0, a = 3) => d(56, t, a, offset);
const store = (t, offset = 0, a = 4) => d(60, t, a, offset);
const arithmetic = (xo, t, a, c, b = 0) =>
  (4 << 26) | (t << 21) | (a << 16) | (b << 11) | (c << 6) | (xo << 1);

// Copy the actual state and scratch bytes at the first fallback instruction.
// Checking only the final result could hide a speculative write overwritten
// by the original body. The late arithmetic exit can have committed stores.
function marked({fragment, hot, fallback, cold, interpreted}, ptr, ram) {
  const starts = [hot, cold, fallback, interpreted];
  const constant = n => [0x41, 128 | (n & 127), 128 | (n >>> 7 & 127),
    128 | (n >>> 14 & 127), 128 | (n >>> 21 & 127), (n >> 28) & 127];
  const copy = (dst, src, size) => [...constant(dst), ...src, ...constant(size), 0xfc, 10, 0, 0];
  const init = [...copy(ptr + 32, [0x20, 0], stateBytes),
    ...copy(ptr + 32 + stateBytes, constant(ram), ramBytes)];
  // Each function has its own offsets. Work backwards within each one
  // so earlier sites retain their offsets when instructions are inserted.
  function instrument(body, indices) {
    const offsets = indices.map(i => starts[i]);
    assert.equal(new Set(offsets).size, indices.length);
    assert.ok(offsets.every(at => Number.isInteger(at) && at > 0 && at < body.code.length));
    for (const i of indices.sort((a,b) => starts[b] - starts[a])) {
      const sites = [{offset:starts[i], address:ptr + 8*i}];
      body = instrumentSites({...body, sites}, i >= 2 ? {init} : {});
    }
    return body;
  }
  if (!fragment.cold) return instrument(fragment, [0, 1, 2, 3]);
  return {...instrument(fragment, [0, 1]), cold:instrument(fragment.cold, [2, 3])};
}

// Splitting the C++ dispatch must preserve all public guest entries,
// imports and direct targets, including a caller's secondary entry.
function dispatchControl(owner) {
  const original = structuredClone(owner);
  const fragment = splitDispatch(owner);
  assert.ok(fragment?.cold);
  assert.deepEqual(owner, original);
  assert.deepEqual(fragment.code, owner.code);
  assert.deepEqual(fragment.entries, owner.entries);
  assert.deepEqual(fragment.heapBases, owner.heapBases);
  assert.deepEqual(fragment.relocs.filter(r => r.kind !== 'cold'),
    owner.relocs.filter(r => r.kind !== 'dispatch'));
  assert.equal(fragment.relocs.filter(r => r.kind === 'cold').length, 1);
  assert.deepEqual(fragment.cold.relocs.map(r => r.kind), ['dispatch']);
  return fragment;
}

// A real zero-depth dispatch must visit the private function. A pending
// Wasm call or an expired budget must return before that transfer.
function markedDispatch(fragment, ptr) {
  const offset = fragment.cold.relocs[0].offset - 1;
  assert.equal(fragment.cold.code[offset], 0x12);
  const cold = instrumentSites({...fragment.cold, sites:[{offset, address:ptr}]});
  return {...fragment, cold};
}

// For a narrow or unaligned cache-inhibited write Dolphin's MMU duplicates
// bytes within the affected 8-byte intervals. The pinned C++ direct path
// misses that behavior. Require the discrepancy only inside these intervals.
function checkUncachedControl(actual, expected, ram, expectedRam, [start, end], label) {
  assert.notDeepEqual(actual.subarray(176, 240), expected.subarray(176, 240), label);
  assert.deepEqual(actual.subarray(0, 176), expected.subarray(0, 176), label);
  assert.deepEqual(actual.subarray(240), expected.subarray(240), label);
  const at = scratch & 0x01ff_ffff;
  assert.equal(Buffer.compare(ram.subarray(0, at + start), expectedRam.subarray(0, at + start)), 0, label);
  assert.equal(Buffer.compare(ram.subarray(at + end), expectedRam.subarray(at + end)), 0, label);
}

// Independent 51-operation shape. Save three raw doubles on the stack,
// use their registers as pairs, and restore lane zero after the stores.
function largeProgram(asm) {
  const words = [asm.stwu(1, 1, -48), d(15, 7, 6, -32768), asm.addi(8, 4, 16)];
  for (let i = 0; i < 3; ++i) words.push(d(54, 29 + i, 1, 8 + i*8));
  for (let i = 0; i < 13; ++i) words.push(load(i, i*8, i < 6 ? 3 : 7));
  for (let i = 0; i < 6; ++i) words.push(arithmetic(12 + i%2, 26 + i, i, 12));
  for (let i = 0; i < 15; ++i) {
    const t = 26 + i%6;
    words.push(arithmetic(14 + i%2, t, 6 + i%6, i%6, t));
  }
  for (let i = 0; i < 6; ++i) words.push(store(26 + i, i*8 - 16, 8));
  for (let i = 0; i < 3; ++i) words.push(d(50, 29 + i, 1, 8 + i*8));
  words.push(asm.addi(1, 1, 48), asm.blr());
  assert.equal(words.length, 51);
  return words;
}

function initial(pc, {src = scratch, dst = scratch + 112, stack = scratch + 256,
    msr = 0x2032, so = false, gqr = 0, values = [], bits = []}) {
  const state = new Uint32Array(248);
  state[1] = stack;
  state[3] = src;
  state[4] = dst;
  state[6] = 0x0010_0000;
  state[32] = 0x18005500;
  state[33] = so ? 0x80000000 : 0;
  state[34] = pc + 1027; // blr masks the low two bits without changing LR
  state[35] = 19;
  state[36] = 0x00015000;
  state[37] = msr;
  state[38] = gqr;
  for (let i = 0; i < 32; ++i)
    state.set([0x11223300 + i, 0x7ff00001, 0x55667700 + i, 0xc0240000], 48 + i*4);
  state.fill(0xabababab, 176, 240);
  const data = new DataView(state.buffer, 176*4, ramBytes);
  for (let i = 0; i < 26; ++i) data.setFloat32(i*4, values[i] ?? (i + 1));
  for (const [offset, word] of bits) data.setUint32(offset, word);
  return state;
}

export async function checkPaired({core, cppRegion, splitRegion, snapshot, pc, asm, translate,
    claimEntries, fprf, census, base, worker, lab, identity, regionHash, bigEndian, mask}) {
  const player = pairedCompiler(lab,lab,{identity,regionHash,readWords:(at,n) => readWords(core,at,n)});
  const variants = [false, true].map(split => ({
    split, name:split ? 'pairedSplit' : 'pairedBody', assemble:split ? splitRegion : cppRegion,
    bind:pairedBinder(census, worker, {split}),
    live:pairedCompiler(census, worker, {identity, regionHash, split,
      readWords:(at, n) => readWords(core, at, n)}),
  }));
  const ptr = core.module._malloc(32 + stateBytes + ramBytes) >>> 0;
  assert.ok(ptr && ptr % 8 === 0 && base);
  const bytes = (at, size) => new Uint8Array(core.module.HEAPU8.buffer, at, size);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer, ptr, 4);
  const ram = core.ram().byteOffset + (scratch & 0x01ff_ffff);
  const expectedRam = new Uint8Array(core.ram().length);
  let programs = 0, cases = 0, fast = 0, exits = 0, fallbacks = 0, interpreted = 0, refused = 0;
  let controlDifferences = 0, returns = 0;

  function compile({bind, live, split, name, assemble}, job, owner, words, supported) {
    const original = structuredClone(owner);
    const result = bind(owner, words, job.packet);
    assert.deepEqual(live(job, words)?.(owner) ?? null, result, name);
    if (!split) assert.deepEqual(player(job,words)?.(owner) ?? null,result,'paired player compiler');
    if (result && !programs) {
      for (const index of [0, 2, 3, 4, 8, 9, 12, 13, 14, 15, 16]) {
        const packet = job.packet.slice();
        packet[index] ^= 1;
        assert.equal(bind(owner, words, packet), null);
        assert.equal(live({...job, packet}, words)?.(owner) ?? null, null);
      }
      assert.equal(live({...job, resume:true}, words), null);
      assert.equal(live(job, words)({...owner, entries:[pc + 4]}), null);
      const tail = [0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2, 0x41, 1, 0x21, 63, 0x0c, 1, 0x0b];
      const charge = owner.code.findIndex((_, i) => tail.every((v,j) => owner.code[i+j] === v));
      assert.ok(charge > 19);
      for (const offset of [17, charge - 1, charge + 7, charge + 13]) {
        const code = owner.code.slice();
        code[offset] ^= 1;
        assert.equal(bind({...owner, code}, words, job.packet), null);
      }
    }
    assert.deepEqual(owner, original);
    if (!supported || fprf) {
      assert.equal(result, null, name);
      return [];
    }
    assert.ok(result, name + ' refused program ' + programs);
    assert.equal(Boolean(result.fragment.cold), split, name);
    assert.deepEqual(result.fragment.entries, owner.entries);
    assert.deepEqual(result.fragment.heapBases, owner.heapBases);
    const results = [{name, assemble, fragment:result.fragment, counted:marked(result, ptr, ram)}];
    if (split) {
      const original = structuredClone(result);
      const combined = combinePaired(result);
      assert.deepEqual(result, original);
      assert.ok(combined);
      assert.equal(combined.fragment.cold, undefined);
      assert.deepEqual(combined.fragment.entries, owner.entries);
      assert.deepEqual(combined.fragment.heapBases, owner.heapBases);
      // Every pinned local group uses one-byte counts and types. Merging
      // the declarations shifts both markers, without changing the hot
      // instructions before the private tail call.
      const {code, relocs, cold} = result.fragment;
      const start = 1 + 2*code[0], shift = 2*(combined.fragment.code[0] - code[0]);
      const stop = relocs.find(r => r.kind === 'cold').offset - 3;
      assert.deepEqual([combined.hot, combined.cold], [result.hot + shift, result.cold + shift]);
      assert.deepEqual(combined.fragment.code.subarray(start + shift, stop + shift), code.subarray(start, stop));
      assert.deepEqual(combined.fragment.code.subarray(combined.interpreted), cold.code.subarray(result.interpreted));
      results.push({name:'combined', assemble:cppRegion, fragment:combined.fragment,
        counted:marked(combined, ptr, ram)});
    }
    return results;
  }

  async function translateLeaf(input, supported = true) {
    const words = input.map(w => w >>> 0);
    const job = await translate(words);
    assert.ok(job.fragment && job.packet);
    const [owner] = claimEntries([job.fragment]);
    const results = variants.flatMap(v => compile(v, job, owner, words, supported));
    if (!results.length) ++refused;
    return {words, assemble(...callers) {
      const split = dispatchControl(owner), callersSplit = callers.map(dispatchControl);
      const handles = [
        {name:'cpp', handle:cppRegion(...callers, owner), control:true},
        {name:'splitDispatch', handle:splitRegion(...callersSplit, split), dispatch:true},
      ];
      if (callers.length) handles.push({name:'splitDispatch marked', dispatchProbe:true,
        handle:splitRegion(...callersSplit, markedDispatch(split, ptr))});
      for (const {name, assemble, fragment, counted} of results) {
        handles.push({name, handle:assemble(...callers, fragment)},
          {name:name + ' marked', handle:assemble(...callers, counted), marked:true});
      }
      return handles;
    }};
  }

  async function prepare(input, supported = true) {
    const {words, assemble} = await translateLeaf(input, supported);
    if (!supported) return;
    const handles = assemble();
    ++programs;
    return (options = {}) => {
      const {budget = 1, fallback = false, cold = false, status = 0, fault, uncached} = options;
      const gated = status === 1 || status === 4;
      const input = initial(pc, options);
      const reset = () => {
        core.loadState(input, pc);
        core.setDowncount(budget);
      };
      reset();
      assert.deepEqual(readWords(core, pc, words.length), words);
      if (!gated) {
        const end = fault === undefined ? words.length : fault + 1;
        for (let i = 0; i < end; ++i) assert.equal(core.interpretOne(), Number(i === fault));
      }
      const reference = snapshot();
      expectedRam.set(core.ram());
      assert.equal(reference[47], gated ? pc : fault === undefined ? pc + 1024 : 0x600);
      if (fault !== undefined) assert.equal(reference[240], pc + 4*fault);
      assert.equal(reference[34], input[34]);
      const hit = Number(!gated && !fallback && !cold && !uncached);
      const miss = Number(fallback), exit = Number(cold), mmu = Number(Boolean(uncached));
      let controlState, controlRam;
      for (const {name, handle, control, dispatch, marked} of handles) {
        reset();
        counters().fill(0n);
        const label = [fprf, programs, cases, name].join(' ');
        const beforeState = bytes(base, stateBytes).slice();
        const beforeRam = bytes(ram, ramBytes).slice();
        assert.equal(core.runRegion(handle), status, label);
        if (control && uncached) {
          controlState = snapshot();
          controlRam = core.ram().slice();
          checkUncachedControl(controlState, reference, controlRam, expectedRam, uncached, label);
          ++controlDifferences;
        } else if (dispatch && uncached) {
          // The dispatch-only change must match C++ even where its MMU
          // path differs from the interpreter. The Rust paths must still
          // match the interpreter across the entire affected interval.
          assert.deepEqual(snapshot(), controlState, label);
          assert.equal(Buffer.compare(core.ram(), controlRam), 0, 'Control MEM1 ' + label);
        } else {
          assert.deepEqual(snapshot(), reference, label);
          assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
        }
        assert.deepEqual(Array.from(counters(), Number), marked ? [hit, exit, miss, mmu] : [0, 0, 0, 0], label);
        if (marked && (miss || mmu)) {
          assert.deepEqual(bytes(ptr + 32, stateBytes), beforeState, 'State before fallback ' + label);
          assert.deepEqual(bytes(ptr + 32 + stateBytes, ramBytes), beforeRam, 'RAM before fallback ' + label);
        }
      }
      ++cases;
      if (!fprf) {
        fast += hit;
        exits += exit;
        fallbacks += miss;
        interpreted += mmu;
      }
    };
  }

  async function checkReturns() {
    const leaf = await translateLeaf([load(31), store(31), asm.addi(3, 3, 8), asm.blr()]);
    const start = pc + 128, exit = pc + 1024;
    const caller = [asm.addi(11, 11, 1), asm.bl(start + 4, pc),
      asm.addi(11, 11, 2), asm.b(start + 12, exit)];
    core.load(start, bigEndian(caller));
    core.loadState(initial(pc, {}), start);
    const fragment = core.translate(start, {mask, ranges:[[start, start + 4*caller.length]]});
    assert.ok(fragment?.relocs.some(r => r.kind === 'call' && r.targetPc === pc));
    assert.deepEqual(fragment.entries, [start, start + 8]);
    const handles = leaf.assemble({...fragment, layout:identity().layout});

    function run(entry, budget, steps, target, hits, options = {}) {
      const input = initial(pc, options);
      if (entry === pc) input[34] = (options.resume ? start + 8 : pc) + 3;
      const reset = () => {
        core.loadState(input, entry);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
      const reference = snapshot();
      expectedRam.set(core.ram());
      assert.equal(reference[47], target);
      assert.equal(reference[34], entry === start ? start + 8 : input[34]);
      assert.equal(reference[249] | 0, budget - steps);
      for (const {name, handle, marked, dispatchProbe} of handles) {
        reset();
        counters().fill(0n);
        const label = [name, 'return', returns, budget].join(' ');
        assert.equal(core.runRegion(handle), 0, label);
        assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        assert.deepEqual(snapshot(), reference, label);
        assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
        const visits = Number(Boolean(dispatchProbe && options.resume && budget > 4));
        assert.deepEqual(Array.from(counters(), Number), marked ? hits : [visits, 0, 0, 0], label);
      }
      ++returns;
    }

    // blr returns to the same entry until the budget expires. Advancing
    // the input makes the numerical exit occur on the first visit only.
    const nonfinite = {bits:[[0, 0x7fc12345]]}, guarded = {gqr:1 << 8};
    run(pc, 8, 8, pc, [2, 0, 0, 0]);
    run(pc, 9, 12, pc, [2, 1, 0, 0], nonfinite);
    run(pc, 8, 8, pc, [0, 0, 2, 0], guarded);
    // The first visit consumes the last pair in MEM1. Re-entering
    // through LR then transfers to the original C++ body with the new
    // r3, both PCs and the remaining budget. No Rust locals can leak.
    const src = 0x80000000 + core.ram().length - 8;
    const saved = core.ram().slice(-8);
    try {
      core.load(src, bigEndian([0x3f800000, 0xc0000000]));
      run(pc, 8, 8, pc, [1, 0, 1, 0], {src});
      run(pc, 9, 12, pc, [1, 0, 2, 0], {src});
    } finally {
      core.load(src, saved);
    }

    // Exhaust the budget at the call, at the return or during the
    // continuation. A positive return must resume the C++ caller.
    run(start, 2, 2, pc, [0, 0, 0, 0]);
    run(start, 6, 6, start + 8, [1, 0, 0, 0]);
    run(start, 7, 8, exit, [1, 0, 0, 0]);
    run(start, 10, 8, exit, [0, 1, 0, 0], nonfinite);
    run(start, 10, 8, exit, [0, 0, 1, 0], guarded);

    // With no pending call, let LR select the caller's secondary entry.
    // Only a positive budget can reach it through the private dispatcher.
    run(pc, 4, 4, start + 8, [1, 0, 0, 0], {resume:true});
    run(pc, 5, 6, exit, [1, 0, 0, 0], {resume:true});
    run(pc, 8, 6, exit, [0, 1, 0, 0], {resume:true, ...nonfinite});
    run(pc, 8, 6, exit, [0, 0, 1, 0], {resume:true, ...guarded});
    run(start + 8, 1, 2, exit, [0, 0, 0, 0]);
  }

  try {
    const move = await prepare([load(31, -4), store(31, 8), asm.blr()]);
    for (const start of [scratch, alias]) {
      for (let low = 0; low < 4; ++low)
        move({src:start + 4 + low, dst:(low ? scratch : start) + 104 + low, budget:32});
    }
    const copy = options => move({src:scratch + 4, dst:alias + 104, ...options});
    copy({values:[-0, 0]});
    copy({values:[2**-149, -(2**-149)]});
    copy({values:[2**-126, 3.4028234663852886e38]});
    for (const bits of [0x7f800000, 0xff800000, 0x7fc12345, 0xff812345])
      for (const offset of [0, 4]) copy({bits:[[offset, bits]], cold:true});
    for (const gqr of [4, 7 << 16, 1 << 8]) copy({dst:scratch + 104, gqr, fallback:true});
    copy({src:0x00100004, fallback:true});
    copy({msr:0x32, status:1});
    copy({msr:0x2033, status:4});
    copy({so:true, status:1});

    // Alias the destination with each input or neither. Both lanes must
    // read all the old operands before the result changes any register.
    for (const xo of [12, 13, 14, 15]) for (const dest of [0, 14, 31, 7]) {
      const run = await prepare([load(0), load(14, 8), load(31, 16),
        arithmetic(xo, dest, 0, 14, xo >= 14 ? 31 : 0), store(dest), asm.blr()]);
      run({budget:6});
      run({budget:7, src:alias, dst:scratch, values:[-0, -2, 3, -4, 0, -0]});
      if (dest !== 0) continue;
      run({values:[2**-120, 1, 2**-20, 2**-20, 0, 0], cold:true});
      run({values:[1, 2**127, 2, 2, 0, 0], cold:true});
      if (xo >= 14) {
        // An exact midpoint remains safe even if the other lane rounds.
        run({values:[1, 1, 1, 1, 2**-24, 0]});
        run({values:[1, 1, 1, 1, 2**-24, 2**-60]});
        // A nonzero residual on the tied lane can reverse nearest-even.
        run({values:[1 + 2**-23, 1, 1.5, 1.5, -(2**-60), 0], cold:true});
        run({values:[1 + 3*2**-23, 1, 1.5, 1.5, 2**-60, 0], cold:true});
      }
    }

    // The second load can observe the first store through another alias.
    const early = await prepare([load(0), store(0), load(1, 8), store(1, 8), asm.blr()]);
    early();
    early({bits:[[12, 0x7fa12345]], cold:true});
    early({dst:alias + 8, bits:[[12, 0x7fa12345]]});

    const stack = await prepare([asm.stwu(1, 1, -32), d(54, 31, 1, 8), load(31), load(1, 8),
      arithmetic(12, 31, 31, 1), store(31), d(50, 31, 1, 8), asm.addi(1, 1, 32), asm.blr()]);
    stack();
    stack({stack:alias + 252, budget:128});
    stack({stack:alias + 44});
    stack({stack:alias + 32, cold:true});
    stack({stack:scratch + 255, fallback:true, status:3, fault:1});
    stack({bits:[[12, 0x7f800000]], cold:true});
    stack({values:[1, 2**-120, 2**-20, 1], cold:true});
    stack({msr:0x32, status:1});

    const large = await prepare(largeProgram(asm));
    for (const budget of [1, 50, 51, 52, 512]) large({budget});
    large({dst:alias, src:alias});
    large({bits:[[100, 0x7fc01234]], cold:true});
    large({gqr:4, fallback:true});

    // Regression cases for MMU::WriteToHardware. Each Rust variant must
    // reproduce the interpreter across all of MEM1. Reconfirm independently
    // that the current C++ control differs only near the intended write.
    const write = await prepare([load(31), store(31), asm.blr()]);
    write({dst:alias + 113, uncached:[112, 128]});
    write({dst:alias + 112, gqr:4, uncached:[112, 120]});
    const update = await prepare([asm.stwu(1, 1, -32), load(5), store(5), asm.addi(1, 1, 32), asm.blr()]);
    update({stack:alias + 255, uncached:[216, 232]});
    assert.equal(controlDifferences, 3);
    await prepare([load(0), store(1), asm.blr()], false);
    await prepare([load(0) | 1 << 15, store(0), asm.blr()], false);
    assert.equal(cases, 96);
    if (!fprf) {
      assert.ok(fast > 0 && exits > 0 && fallbacks > 0 && interpreted === controlDifferences);
      await checkReturns();
    }
    console.log('Dolphin paired-single comparisons', {fprf,
      variants:[...variants.map(v => v.name), 'combined', 'splitDispatch'],
      programs, cases, fast, exits, fallbacks, interpreted, refused, controlDifferences, returns});
  } finally {
    core.module._free(ptr);
  }
}
