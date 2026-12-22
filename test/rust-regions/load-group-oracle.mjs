// SPDX-License-Identifier: GPL-2.0-or-later
// Test only genuine analyzed loads from synthetic guest programs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {loadGroupBinder, markLoadGroup, padLoadGroup} from './load-groups.js';
import {BatchPipeline} from './pipeline.js';

const scratch = 0x8010_0000, uncached = 0xc010_0000, outside = 0x0010_0000;
const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);

function marked({fragment, sites}, ptr) {
  const probes = [];
  for (const {hot, fallback} of sites) {
    probes.push({offset:hot, address:ptr, edge:false}, {offset:fallback, address:ptr + 8, edge:false});
  }
  for (const r of fragment.relocs) {
    if (r.kind === 'import' && r.name === 'read_u32')
      probes.push({offset:r.offset - 1, address:ptr + 16, edge:false});
  }
  return instrumentSites({...fragment, sites:probes.sort((a, b) => a.offset - b.offset)});
}

function verifyFallback(owner, result) {
  const {fragment, sites} = result;
  assert.deepEqual(fragment.entries, owner.entries);
  assert.deepEqual(fragment.heapBases, owner.heapBases);
  assert.equal(fragment.relocs.length, owner.relocs.length + sites.length);
  for (const [i, {offset, ...target}] of owner.relocs.entries()) {
    const {offset:moved, ...actual} = fragment.relocs[i];
    assert.deepEqual(target, actual);
    const width = target.kind === 'hint' ? 1 : 5;
    assert.deepEqual(fragment.code.slice(moved, moved + width), owner.code.slice(offset, offset + width));
  }
  for (const r of fragment.relocs.slice(owner.relocs.length)) {
    assert.equal(r.form, 'const');
    assert.equal(r.name, 'ram_base');
    assert.equal(r.kind, 'heap');
    assert.equal(fragment.code[r.offset - 1], 0x41);
  }
}

// Keep the batch's entry and heap identity. A displaced helper still
// starts with the same padded byte, so the interval proof must catch it.
function checkRebase(compile, owner, lowered, {start, fallback, end, loads}) {
  const limit = start + end - fallback - 1;
  const read = lowered.relocs.filter(r => r.kind === 'import' && r.name === 'read_u32' &&
    r.offset >= start && r.offset < limit);
  assert.equal(read.length, loads);
  const code = lowered.code.slice();
  code[start + 3] ^= 1; // first displacement
  assert.equal(compile(owner, {...lowered, code}), null);
  const relocs = lowered.relocs.map(r => r === read.at(-1) ? {...r, offset:r.offset + 1} : r);
  assert.equal(compile(owner, {...lowered, code:lowered.code.slice(), relocs}), null);
  const renamed = lowered.relocs.map(r => r === read[0] ? {...r, name:'read_u16'} : r);
  assert.throws(() => compile(owner, {...lowered, code:lowered.code.slice(), relocs:renamed}),
    /Changed lowered frame or relocations/);
}

export async function checkLoadGroups({core, cppRegion, snapshot, pc, asm, identity, translate,
    regionHash, claimEntries, fprf, census, analysis}) {
  const host = {identity, regionHash, readWords:(at, n) => readWords(core, at, n)};
  const bind = loadGroupBinder(census, analysis, host);
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(worker)));
  const state = new Uint32Array(248);
  state[37] = 0x2032;
  state[5] = 0x11223344;
  state.set([0x78563412, 0xefcdab89, 0xbebafeca, 0x11223344, 0x08001080], 176);
  const ptr = core.module._malloc(48) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer, ptr, 6);
  let programs = 0, cases = 0, fast = 0, misses = 0, helpers = 0;
  let shifted = 0, composed = 0;
  const {lwz, addi, b, beq} = asm;
  const exit = pc + 256;

  async function prepare(input, expected, selectedPc) {
    const words = input.map(n => n >>> 0);
    const job = await translate(words);
    assert.ok(job.fragment && job.packet);
    const [owner] = claimEntries([job.fragment]);
    const original = structuredClone(owner);
    const result = bind(job, words)?.(owner) ?? null;
    assert.deepEqual(owner, original);
    if (!expected) {
      assert.equal(result, null);
      return;
    }
    assert.ok(result, 'No generated loads for program ' + programs);
    verifyFallback(owner, result);
    assert.deepEqual(result.sites.map(s => s.loads), expected);
    if (words.at(-1) === asm.blr() && job.packet[7] === 1) {
      assert.equal(job.packet[11], 4); // ordinary return, no FP gate
      const missingReturn = {...job, packet:job.packet.with(11, 0)};
      assert.equal(bind(missingReturn, words)?.(owner) ?? null, null);
    }
    if (!programs) {
      // The same byte pattern is insufficient without the matching
      // relocation and an unchanged, complete set of guest words.
      for (const change of [
        f => { f.relocs.find(r => r.kind === 'heap').form = 'offset'; },
        f => { f.relocs.find(r => r.kind === 'heap').name = 'l1_base'; },
        f => { f.relocs.find(r => r.kind === 'import').name = 'read_u16'; },
        f => { f.code[f.relocs.find(r => r.kind === 'heap').offset] ^= 1; },
        f => { f.relocs.push({...f.relocs.find(r => r.kind === 'import')}); },
        f => { f.relocs = f.relocs.filter(r => r.kind !== 'heap'); }
      ]) {
        const copy = structuredClone(job);
        change(copy.fragment);
        assert.equal(bind(copy, words)?.(copy.fragment) ?? null, null);
      }
      const stale = bind(job, words);
      const ram = core.ram();
      const index = pc - 0x80000000;
      assert.ok(index >= 0 && index < ram.length);
      try {
        ram[index] ^= 1;
        assert.equal(stale(owner), null);
      } finally {
        ram[index] ^= 1;
      }
      assert.deepEqual(stale(owner), result);
    }
    const handles = [owner, result.fragment, marked(result, ptr)].map(f => cppRegion(f));
    if (selectedPc !== undefined) {
      const select = loadGroupBinder(census, analysis, host, selectedPc);
      const compile = select(job, words);
      const raw = compile(owner);
      assert.deepEqual(raw.sites.map(s => s.pc), [selectedPc]);
      const lowered = batch.lower(owner);
      const before = structuredClone(lowered);
      const edit = compile(owner, lowered);
      assert.ok(edit, 'Missing cumulative load group ' + programs);
      verifyFallback(lowered, edit);
      const site = edit.sites[0];
      assert.deepEqual(edit.sites.map(s => [s.pc, s.loads]), [[selectedPc, raw.sites[0].loads]]);
      if (site.start !== raw.sites[0].start) ++shifted;
      checkRebase(compile, owner, lowered, site);
      // The last source word belongs to the suffix. Even an unchanged
      // load interval cannot authorize a replacement after it changes.
      const stale = loadGroupBinder(census, analysis, {...host, readWords(at, n) {
        const current = readWords(core, at, n);
        current[n - 1] ^= 4;
        return current;
      }}, selectedPc);
      assert.equal(stale(job, words)(owner, lowered), null);
      assert.deepEqual(compile(owner, lowered), edit);
      handles.push(cppRegion(lowered), cppRegion(edit.fragment),
        cppRegion(markLoadGroup(edit, ptr, instrumentSites)), cppRegion(padLoadGroup(edit, lowered)));
      assert.deepEqual(lowered, before);
      assert.deepEqual(owner, original);
    }
    if (result.sites.length === 1) handles.push(cppRegion(padLoadGroup(result, owner)));
    ++programs;
    return (steps, {base = scratch, sp = scratch, entry = pc, budget = 1, cr = 0, fp = true,
        hit = 1, fallback = 0, reads = 0, status = 0, selected = [hit, fallback, reads]} = {}) => {
      state[1] = sp;
      state[3] = base;
      state[32] = cr;
      state[34] = exit + 3;
      state[37] = fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(state, entry);
        core.setDowncount(budget);
      };
      reset();
      for (let step = 0; step < steps; ++step) assert.equal(core.interpretOne(), 0);
      const reference = snapshot();
      const [hot, cold, calls] = selected;
      const markedCounts = [hot + cold, hot, hot, cold, calls, hot + cold];
      for (const [i, handle] of handles.entries()) {
        reset();
        counters().fill(0n);
        const label = [programs, cases, i, steps].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), reference, label);
        const expectedCounts = i === 2 ? [hit, fallback, reads, 0, 0, 0] :
          i === 5 ? markedCounts : [0, 0, 0, 0, 0, 0];
        assert.deepEqual(Array.from(counters(), Number), expectedCounts, label);
      }
      if (selectedPc !== undefined) ++composed;
      ++cases;
      fast += hit;
      misses += fallback;
      helpers += reads;
      return reference;
    };
  }
  try {
    const pair = [lwz(4, 3, 0), lwz(5, 3, 4), b(pc + 8, exit)];
    const run = await prepare(pair, [2]);
    for (const alias of [scratch, uncached]) {
      for (let low = 0; low < 4; ++low) {
        const result = run(3, {base:alias + low});
        if (low === 0) assert.deepEqual([...result.slice(4, 6)], [0x12345678, 0x89abcdef]);
      }
    }
    for (const start of [0x80000000, 0xc0000000]) {
      run(3, {base:start});
      run(3, {base:start + core.ram().length - 8});
      // The first word still fits. The fallback must perform both original
      // operations, taking exactly one helper on the second word.
      run(3, {base:start + core.ram().length - 4, hit:0, fallback:1, reads:1});
    }
    run(3, {base:outside, hit:0, fallback:1, reads:2});
    for (const offsets of [[-4, 4], [32767, -32768], [4, -1, 0], [12, 8, 4, 0], [0, 1, 0, 1]]) {
      const ops = offsets.map((d, i) => lwz([0, 31, 5, 31][i], 3, d));
      const test = await prepare([...ops, addi(4, 31, -1), b(pc + 4 * (ops.length + 1), exit)], [ops.length]);
      for (const base of [scratch, uncached + 3]) test(ops.length + 2, {base, budget:32});
      test(ops.length + 2, {base:outside, hit:0, fallback:1, reads:ops.length});
    }
    // Cold entry and two independent guards in the same fragment.
    const next = pc + 12;
    const chain = await prepare([...pair.slice(0, 2), beq(pc + 8, exit),
      lwz(7, 3, 8), lwz(8, 3, 12), b(next + 8, exit)], [2, 2]);
    chain(3, {budget:3});
    chain(3, {budget:7, cr:0x20000000});
    chain(6, {budget:4, hit:2});
    chain(6, {budget:7, base:outside, hit:0, fallback:2, reads:4});
    chain(3, {entry:next, budget:2});

    // Restore two nonvolatile registers and a different LR from the
    // oracle's scratch window. Both return addresses lie outside the
    // fragment. Only the branch target drops the low bits of LR.
    const frame = new DataView(state.buffer, 176 * 4, 256);
    frame.setUint32(24, 0x1122abef);
    frame.setUint32(28, 0xfedc4567);
    frame.setUint32(36, exit + 67);
    const mtlr0 = (31 << 26) | (8 << 16) | (467 << 1);
    const restore = [lwz(0, 1, 36), lwz(31, 1, 28), lwz(30, 1, 24),
      addi(1, 1, 32), mtlr0, asm.blr()];
    const epilogue = await prepare(restore, [3], pc);
    // The first block executes even on an exhausted budget. mtlr costs
    // two cycles and the original suffix charges the entire block.
    for (const sp of [scratch, uncached]) for (const budget of [0, 1, 7, 8, 32]) {
      const result = epilogue(6, {sp, budget});
      assert.deepEqual([result[0], result[1], result[30], result[31], result[34], result[47], result[249] | 0],
        [exit + 67, sp + 32, 0x1122abef, 0xfedc4567, exit + 67, exit + 64, budget - 7]);
    }
    assert.equal(epilogue(6, {fp:false, budget:32})[47], exit + 64);
    const slow = epilogue(6, {sp:outside, budget:32, hit:0, fallback:1, reads:3});
    assert.equal(slow[47], (slow[34] & ~3) >>> 0);
    assert.ok(slow[47] < pc || slow[47] >= pc + 4 * restore.length);

    // Enter the return block directly or via fallthrough. The branch
    // can also leave the fragment or exhaust time before the prefix.
    const alternate = await prepare([beq(pc, exit), ...restore], [3], pc + 4);
    assert.equal(alternate(1, {budget:1, hit:0})[47], pc + 4);
    assert.equal(alternate(1, {budget:32, cr:0x20000000, hit:0})[47], exit);
    assert.equal(alternate(7, {budget:32})[47], exit + 64);
    assert.equal(alternate(6, {entry:pc + 4, budget:7})[47], exit + 64);

    // The batch can shorten the add before the second group. Only the
    // triple is selected, even when both groups need their read helpers.
    const second = await prepare([...pair.slice(0, 2), addi(9, 9, 1), beq(pc + 12, exit),
      ...restore], [2, 3], pc + 16);
    second(4, {budget:4, selected:[0, 0, 0]});
    second(10, {budget:32, hit:2, selected:[1, 0, 0]});
    second(10, {budget:32, base:outside, sp:outside, hit:0, fallback:2, reads:5, selected:[0, 1, 3]});
    second(6, {entry:pc + 16, budget:32});

    // A partially in-range group must re-enter the untouched accesses.
    // Keep LR independent of the last word returned by the slow helper.
    for (const count of [2, 3, 4]) {
      const loads = Array.from({length:count}, (_, i) => lwz(6 + i, 3, 4 * i));
      const ret = await prepare([...loads, asm.blr()], [count], count >= 3 ? pc : undefined);
      const end = 0x80000000 + core.ram().length;
      assert.equal(ret(count + 1, {base:end - 4 * count, budget:32})[47], exit);
      const partial = ret(count + 1, {base:end - 4 * (count - 1), budget:32, hit:0, fallback:1, reads:1});
      assert.equal(partial[47], exit);
      assert.equal(partial[34], exit + 3);
    }
    await prepare([...pair.slice(0, 2), 0xfc201090, asm.blr()], null);
    await prepare([...pair.slice(0, 2), 0x4d820020, b(pc + 12, exit)], null); // beqlr

    // The FP gate belongs to the whole mixed block. When disabled, even
    // the leading integer loads must stay untouched.
    for (const fp of [0xfc201090, 0xfc22182a]) {
      const mixed = await prepare([...pair.slice(0, 2), fp, b(pc + 12, exit)], [2]);
      mixed(4, {budget:9});
      mixed(4, {base:outside, hit:0, fallback:1, reads:2});
      mixed(0, {fp:false, hit:0, status:1});
    }
    for (const prefix of [[lwz(4, 3, 0)], [lwz(3, 3, 0), lwz(4, 3, 4)],
      [lwz(4, 0, 4), lwz(5, 0, 8)], [lwz(4, 3, 0), lwz(5, 7, 4)],
      [lwz(4, 3, 0) | 1 << 26, lwz(5, 3, 4)], [addi(3, 3, 4), ...pair.slice(0, 2)]])
      await prepare([...prefix, b(pc + 4 * prefix.length, exit)], null);
    assert.ok(shifted > 0, 'Expected a moved load group after batch lowering');
    console.log('Dolphin grouped load comparisons', {fprf, programs, cases, fast, misses, helpers, composed, shifted});
  } finally {
    core.module._free(ptr);
  }
}
