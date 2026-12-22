// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {directCompiler} from './direct.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/compiler_worker.wasm', import.meta.url);
const mem1 = 0x8000_0000;

// Keep a private, big-endian copy across the production translator's yield.
export function readWords(core, entry, count) {
  const ram = core.ram(), offset = entry - mem1;
  assert.ok(offset >= 0 && offset % 4 === 0 && offset + 4 * count <= ram.length);
  const bytes = ram.slice(offset, offset + 4 * count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return Array.from({length:count}, (_, i) => view.getUint32(i * 4));
}

export async function checkDirect({core, pc, asm, bigEndian, mask, upstream, snapshot, fprf, analysis}) {
  const {coreAotKeyParts, coreAssembleOptions, coreHeapBases, coreRegionTranslator} =
    await upstream('src/aot-orchestrator.js');
  const {assembleRegion, claimEntries, regionModuleEntries, regionModuleLayout,
    REGION_ENTRY_FRAGMENTS_SECTION} = await upstream('src/aot-region-module.js');
  const {regionHash} = await upstream('src/aot-plan.js');
  const {makeRng, randomState, PRODUCTION_DISABLE_MASK} = await upstream('tests/helpers/jit-oracle.mjs');
  const compile = analysis?.compile ?? directCompiler(new WebAssembly.Module(readFileSync(worker)));
  const m = core.module;
  const identity = () => ({...coreAotKeyParts(m), layout:m._DolphinWeb_AotLayoutHash() >>> 0,
    heapBases:coreHeapBases(m)});
  const key = identity();
  if (analysis) {
    assert.deepEqual(key, analysis.key);
    assert.equal(key.compilerVersion, 0x72c00025);
    assert.deepEqual([key.codegenMask, key.layout], fprf ? [0xc8270000, 0x9ad4b883] : [0x48270000, 0x225b3795]);
  } else {
    assert.equal(key.compilerVersion, 37);
    assert.deepEqual([key.codegenMask, key.layout], fprf ? [2284257280, 2527247686] : [136773632, 86467364]);
  }
  assert.equal(mask, PRODUCTION_DISABLE_MASK);
  assert.equal(key.codegenMask & 0x3fffffff, mask);
  assert.equal(key.codegenMask >>> 31, Number(fprf));
  // The layout hash does not pin the state offsets the emitted body uses.
  const ptr = m._malloc(16);
  assert.ok(ptr);
  try {
    m._DolphinWeb_JitStateLayout(ptr);
    assert.deepEqual([...new Uint32Array(m.HEAPU8.buffer, ptr, 4)], [0, 4, 752, 1]);
  } finally {
    m._free(ptr);
  }
  const {helperNames, assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain && (mask & (1 << 16)));
  const translator = coreRegionTranslator(m, analysis ?
    {mask:key.codegenMask, helperNames, maxContinuations:0} : {mask, helperNames});
  const hashOf = (entry, words, ranges) => regionHash(at => words[(at - entry) / 4], ranges);
  const rng = makeRng(0xdbc134);
  let cases = 0, linkedCases = 0, programs = 0, distinct = 0;

  async function translate(entry, instructions, input) {
    core.load(entry, bigEndian(instructions));
    core.loadState(input, entry);
    const words = readWords(core, entry, instructions.length);
    assert.deepEqual(words, instructions.map(w => w >>> 0));
    const ranges = [[entry, entry + 4 * words.length]];
    const hash = hashOf(entry, words, ranges);
    assert.ok(hash && hash !== '0000000000000000');
    const plan = {entry, ranges, hash};
    const [result] = await translator.translate([plan]);
    const packet = analysis?.readAnalysis();
    if (analysis) assert.ok(packet);
    assert.equal(result.reason, undefined);
    assert.equal(result.continuations?.length ?? 0, 0);
    assert.equal(result.entry, entry);
    const {fragment} = result;
    assert.equal(fragment.entry, entry);
    assert.equal(fragment.layout, key.layout);
    assert.deepEqual(fragment.heapBases, key.heapBases);
    assert.deepEqual(identity(), key);
    return {plan, words, key, fragment, packet};
  }

  // Only a complete, still-current pair of entries can be substituted.
  // The plan's hash alone cannot authorize a stale or trimmed body.
  function bind(job, owner) {
    const {plan:{entry, ranges, hash}, fragment, words} = job;
    const entries = [pc, pc + 8];
    if (!owner || entry !== pc || fragment.entry !== entry || owner.entry !== entry ||
        !same(ranges, [[entry, entry + 16]]) || !same(job.key, key) || !same(identity(), key) ||
        owner.code !== fragment.code || !same(owner.entries, entries) || !same(fragment.entries, entries) ||
        owner.layout !== key.layout || !same(owner.heapBases, key.heapBases)) return null;
    const current = readWords(core, entry, 4);
    if (!same(current, words) || hashOf(entry, current, ranges) !== hash) return null;
    return {entry, words:current, hash, packet:job.packet, layout:owner.layout, compilerVersion:key.compilerVersion,
      codegenMask:key.codegenMask};
  }

  async function negatives(job, owner, input) {
    const {plan, words} = job;
    const bad = {...plan, hash:(plan.hash[0] === 'a' ? 'b' : 'a') + plan.hash.slice(1)};
    assert.equal((await translator.translate([bad]))[0].reason, 'hash-mismatch');
    assert.equal(bind({...job, plan:bad}, owner), null);
    assert.equal(bind({...job, plan:{...plan, ranges:[[pc, pc + 12]]}}, owner), null);
    assert.equal(bind({...job, words:[words[0] ^ 1, ...words.slice(1)]}, owner), null);
    assert.equal(bind({...job, key:{...key, compilerVersion:36}}, owner), null);
    assert.equal(bind({...job, key:{...key, codegenMask:(key.codegenMask ^ 0x80000000) >>> 0}}, owner), null);
    assert.equal(bind(job, {...owner, layout:key.layout + 1}), null);
    assert.equal(bind(job, {...owner, entry:pc + 8}), null);
    // A real C++ fragment owns the second entry first.
    const interior = await translate(pc + 8, words.slice(2), input);
    const [, trimmed] = claimEntries([interior.fragment, job.fragment]);
    assert.deepEqual(trimmed.entries, [pc]);
    assert.equal(bind(job, trimmed), null);
    const [, missing] = claimEntries([job.fragment, job.fragment]);
    assert.equal(bind(job, missing), null);
    try {
      core.load(pc + 8, bigEndian([words[2] ^ 1]));
      assert.equal(bind(job, owner), null);
      assert.equal((await translator.translate([plan]))[0].reason, 'hash-mismatch');
    } finally {
      core.load(pc + 8, bigEndian([words[2]]));
    }
    assert.deepEqual(bind(job, owner)?.words, words);
    if (analysis) {
      const request = {...bind(job, owner), optimized:true};
      for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 13, 14, 15, 16, 26, 29, 40, 43, 55, 58]) {
        const packet = job.packet.slice();
        packet[i] ^= 1;
        assert.equal(compile({...request, packet}), null, 'Altered analysis word ' + i);
      }
      assert.equal(compile({...request, packet:job.packet.subarray(1)}), null);
      assert.equal(compile({...request, hash:bad.hash}), null);
      assert.equal(compile({...request, compilerVersion:37}), null);
    }
  }

  function pack(fragments) {
    const claimed = claimEntries(fragments);
    assert.deepEqual(claimed, fragments);
    const group = assembleRegion(claimed, {...assemble, fragmentEntries:true});
    assert.equal(group.hintsDropped, 0);
    assert.equal(group.hintsConflicting, 0);
    const module = new WebAssembly.Module(group.bytes);
    const entries = fragments.flatMap((f, i) => f.entries.map(at => [at, i])).sort((a,b) => a[0] - b[0]);
    assert.deepEqual(group.entries, entries);
    assert.deepEqual(regionModuleEntries(module), entries.map(([at]) => at));
    assert.equal(regionModuleLayout(module), key.layout);
    const [section] = WebAssembly.Module.customSections(module, REGION_ENTRY_FRAGMENTS_SECTION);
    assert.deepEqual([...new Uint32Array(section)], entries.map(([, i]) => i));
    const handle = core.compile(group.bytes);
    assert.ok(handle > 0);
    return handle;
  }

  for (const bo of [4, 12]) for (let bit = 0; bit < 32; ++bit) {
    const next = (bit + 1) % 32;
    const source = bit % 3 === 0 ? 0 : bo === 4 ? bit : next;
    const dest = bit % 5 === 0 ? bit : next;
    const read = bit !== 0 && bit % 4 === 0 ? next : bit;
    const imm = [-32768, -1, 1, 32767][bit % 4];
    const taken = pc + (bit % 2 ? -64 : 64);
    const exit = pc + (bit % 2 ? 96 : -96);
    const input = randomState(rng);
    input[0] = 0x76543210;
    if (source) input[source] = imm > 0 ? 0xffffffff : 0;
    input[33] &= 0x7fffffff;
    input[37] = 0x2032;
    const job = await translate(pc, [asm.addi(bit, source, imm), asm.bc(bo, bit, pc + 4, taken),
      asm.addi(dest, read, ~imm), asm.b(pc + 12, exit)], input);
    const [owner] = claimEntries([job.fragment]);
    if (!programs) await negatives(job, owner, input);
    const rust = [false, true].map(optimized => {
      const request = bind(job, owner);
      assert.ok(request);
      const result = compile({...request, optimized});
      assert.ok(result);
      assert.equal(result.entry, owner.entry);
      assert.equal(result.layout, owner.layout);
      assert.deepEqual(result.entries, owner.entries);
      assert.notDeepEqual(result.code, owner.code);
      // The real loader requires the session's bases even without heap sites.
      return {...result, heapBases:owner.heapBases};
    });
    ++programs;
    if (!same(rust[0].code, rust[1].code)) ++distinct;
    const bodies = [owner, ...rust];
    for (const f of bodies) {
      const links = f.relocs.filter(r => r.kind !== 'hint');
      assert.equal(links.length, 2);
      assert.ok(links.some(r => r.kind === 'dispatch'));
      assert.ok(links.some(r => r.kind === 'jump' && r.targetPc === exit));
      for (const r of links) assert.equal(f.code[r.offset - 1], 0x12); // return_call
    }
    const handles = bodies.map(f => pack([f]));
    function run(offset, branch, budget, steps, end, so = false, group = handles) {
      const initial = input.slice(), flag = 0x80000000 >>> bit;
      initial[32] = branch === (bo === 12) ? initial[32] | flag : initial[32] & ~flag;
      if (so) initial[33] |= 0x80000000;
      const reset = () => {
        core.loadState(initial, pc + offset);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      assert.equal(core.pc(), end);
      assert.equal(core.downcount(), budget - steps);
      for (const [i, handle] of group.entries()) {
        const label = [bo, bit, offset, branch, budget, steps, i].join(' ');
        reset();
        assert.equal(core.runRegion(handle), steps ? 0 : 1, label);
        assert.deepEqual(snapshot(), expected, label);
      }
      ++cases;
      if (group !== handles) ++linkedCases;
    }
    for (const budget of [1, 2, 3, 4, 5]) {
      run(0, true, budget, 2, taken);
      run(0, false, budget, budget <= 2 ? 2 : 4, budget <= 2 ? pc + 8 : exit);
      run(8, true, budget, 2, exit);
    }
    for (const offset of [0, 8]) run(offset, false, 5, 0, pc + offset, true);
    run(4, false, 5, 0, pc + 4); // the dispatcher's non-entry path

    if (bit === 3) {
      // Put C++ destinations on both sides of the Rust fragment. The
      // conditional dispatch and the fixed jump must reach different bodies.
      const stop = pc + 512;
      const tail = async (at, add) => (await translate(at,
        [asm.addi(27, 27, add), asm.b(at + 4, stop)], input)).fragment;
      const left = await tail(taken, 17), right = await tail(exit, -23);
      const linked = bodies.map(f => pack([left, f, right]));
      run(0, true, 2, 2, taken, false, linked);
      run(0, true, 3, 4, stop, false, linked);
      run(0, false, 4, 4, exit, false, linked);
      run(0, false, 5, 6, stop, false, linked);
      run(8, false, 3, 4, stop, false, linked);
    }
  }
  assert.ok(distinct > 0 && linkedCases > 0);
  console.log('Dolphin direct Rust comparisons', {fprf, analyzed:Boolean(analysis), programs, cases, linkedCases, distinct});
}
