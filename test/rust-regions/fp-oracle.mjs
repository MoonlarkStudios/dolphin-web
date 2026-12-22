// SPDX-License-Identifier: GPL-2.0-or-later
// Compare the real Dolphin interpreter and region helpers with and without
// the shared FP helper. Every guest instruction is synthetic.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BatchPipeline, RegionPipeline} from './pipeline.js';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {pairedBinder} from './paired-body.js';
import {privateAssembler} from './private-assembler.mjs';
import {loadPrivateFpAssembler, outlineFp} from './private-fp.js';

const scratch = 0x80100000;
const pairs = 24;
const store = (r, d) => ((36 << 26) | (r << 21) | (7 << 16) | d) >>> 0;
const lfd = ((50 << 26) | (29 << 21) | (10 << 16)) >>> 0;

// Alternate single and double precision. Every result survives in its
// own FPR, including the high lane for the single-precision operations.
const arithmetic = Array.from({length:pairs}, (_, i) => {
  const xo = [21, 20, 25][i % 3]; // add, subtract, multiply
  const source = xo === 25 ? 3 << 6 : 3 << 11;
  return (((i % 2 ? 59 : 63) << 26) | ((i + 5) << 21) | (2 << 16) | source | (xo << 1)) >>> 0;
});

function state(exit, {x = 1.5, y = -2, msr = 0x2032, fpscr = 0x15000, pending = 0, fault = false}) {
  const input = new Uint32Array(248);
  input[7] = scratch;
  input[8] = 0x41524344;
  input[10] = scratch + 16 + Number(fault);
  input[32] = 0x185aa588;
  input[34] = exit + 3;
  input[35] = 0x33333333;
  input[36] = fpscr;
  input[37] = msr;
  input[46] = pending;
  input.fill(0xc0000000, 48, 176);
  input.fill(0xaaaaaaaa, 176, 240);
  const data = new DataView(input.buffer);
  data.setFloat64(56*4, x, true);
  data.setFloat64(60*4, y, true);
  return input;
}

function helperSites(fragment, kind) {
  return fragment.relocs.filter(r => r.kind === kind && (kind !== 'import' || r.name === 'fp'))
    .map(r => r.offset - 1).sort((a,b) => a - b);
}

function counted(fragment, offsets, ptr) {
  const sites = offsets.map((offset, i) => ({offset, address:ptr + 8*i}));
  for (const {offset} of sites) assert.equal(fragment.code[offset], 0x10);
  return instrumentSites({...fragment, sites});
}

// The production region already checked MSR at entry (patch 0121).
// Only this synthetic clone changes the constant predicate to execute
// the dormant outer helper. Never install a forced arm in the dispatcher.
function forceOuter(fragment) {
  const code = fragment.code.slice();
  const guards = fragment.relocs.filter(({kind, likely, offset:i}) => kind === 'hint' && likely &&
    code[i-2] === 0x41 && code[i-1] === 1 && code[i] === 4 && code[i+1] === 0x40);
  assert.equal(guards.length, pairs);
  for (const guard of guards) code[guard.offset - 1] = 0;
  return {...fragment, code};
}

export async function checkFpOutline({core, pc, asm, mask, bigEndian, snapshot, fprf, source, upstream,
    regionHash, translatePaired, census, paired}) {
  const {assembleRegion, claimEntries, regionHeapOfBytes, patchRegionHeap} = await upstream('src/aot-region-module.js');
  const {coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
  const assembler = readFileSync(new URL('src/aot-region-module.js', source), 'utf8');
  const {assembleRegion:assembleFp} = await loadPrivateFpAssembler(assembler);
  const {assemble} = coreAssembleOptions(core.module);
  const layout = core.module._DolphinWeb_AotLayoutHash() >>> 0;
  const ptr = core.module._malloc(16*pairs) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer, ptr, 2*pairs);
  const expectedRam = new Uint8Array(core.ram().length);
  const start = pc + 256, exit = pc + 1024;
  let cases = 0, forcedCases = 0, installed = 0, invalidated = 0, inner = 0, outer = 0;
  let outlined = 0, refused = 0, composed = 0, mixed = 0;
  const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
  const module = new WebAssembly.Module(readFileSync(worker));

  function translate(entry, words) {
    const ranges = [[entry, entry + 4*words.length]];
    core.load(entry, bigEndian(words));
    core.loadState(state(exit, {}), entry);
    const fragment = core.translate(entry, {ranges, mask});
    assert.ok(fragment);
    return {...fragment, layout};
  }

  function compile(words, {chain = false, caller = false, force = false} = {}) {
    const others = [];
    if (caller) {
      const f = translate(start, [asm.addi(11, 11, 1), asm.bl(start + 4, pc),
        asm.addi(11, 11, 2), asm.b(start + 12, exit)]);
      assert.deepEqual(f.entries, [start, start + 8]);
      assert.ok(f.relocs.some(r => r.kind === 'call' && r.targetPc === pc));
      assert.equal(outlineFp(f), null);
      others.push(f);
      // Another fragment already imports fp for its single paired helper.
      // It must keep addressing the original helper after outlining.
      const paired = translate(start + 32, [0x1082182a, asm.blr()]); // ps_add f4, f2, f3
      assert.equal(helperSites(paired, 'import').length, 1);
      assert.equal(outlineFp(paired), null);
      others.push(paired);
    }
    const translated = translate(pc, words);
    const original = force ? forceOuter(translated) : translated;
    const saved = structuredClone(original);
    const result = outlineFp(original);
    assert.deepEqual(original, saved);
    const before = helperSites(original, 'import');
    assert.equal(before.length, 2*pairs);
    if (fprf) {
      // The experiment admits only the pinned FPRF-off layout. Keep the
      // same interpreter comparisons and require byte-identical assembly.
      assert.equal(result, null);
      ++refused;
    } else {
      assert.equal(result?.pairs, pairs);
      assert.deepEqual(result.fragment.entries, original.entries);
      assert.deepEqual(result.fragment.heapBases, original.heapBases);
      assert.deepEqual(result.sites, helperSites(result.fragment, 'privateFp'));
      assert.equal(result.sites.length, before.length);
      assert.deepEqual(helperSites(result.fragment, 'import'), []);
      ++outlined;
    }
    const {fragment, sites} = result ?? {fragment:original, sites:before};

    const options = {...assemble, fragmentEntries:true, chain};
    const cpp = assembleRegion([...others, original], options);
    const fp = assembleFp([...others, fragment], options);
    const cppCounted = assembleRegion([...others, counted(original, before, ptr)], options);
    const fpCounted = assembleFp([...others, counted(fragment, sites, ptr)], options);
    if (fprf) {
      assert.deepEqual(fp.bytes, cpp.bytes);
      assert.deepEqual(fpCounted.bytes, cppCounted.bytes);
    }
    const modules = [cpp, cppCounted, fp, fpCounted];
    if (caller && !fprf && !force) {
      // Preserve the source-bound pass order. Include a real edit by the
      // existing Wasm guard pass, then obtain the final probe coordinates.
      const batch = new BatchPipeline(module);
      const rewritten = batch.lower(original);
      assert.deepEqual(rewritten, new RegionPipeline(module).lower(original));
      assert.ok(batch.report().stages[0].guards > 0);
      const edit = outlineFp(rewritten);
      assert.equal(edit?.pairs, pairs);
      modules.push(assembleFp([...others, edit.fragment],options),
        assembleFp([...others,counted(edit.fragment,edit.sites,ptr)],options));
    }
    const handles = modules.map(module => {
      assert.deepEqual(module.entries, cpp.entries);
      assert.deepEqual(module.helpers, cpp.helpers);
      assert.ok(module.helpers.includes('fp'));
      assert.equal(module.layout, layout);
      assert.deepEqual([module.hintsDropped, module.hintsConflicting], [0, 0]);
      const heap = regionHeapOfBytes(module.bytes);
      assert.equal(heap.sites.length, original.relocs.filter(r => r.kind === 'heap').length);
      assert.equal(patchRegionHeap(module.bytes, heap), module.bytes);
      const handle = core.compile(module.bytes);
      assert.ok(handle > 0);
      return handle;
    });
    assert.equal(new Set(handles).size, handles.length);
    assert.deepEqual(original, saved);

    function run(steps, hits, options = {}) {
      const {budget = 100, entry = pc, status = 0, target = exit} = options;
      const input = state(exit, options);
      const reset = () => {
        core.loadState(input, entry);
        core.setDowncount(budget);
        counters().fill(0n);
      };
      reset();
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(), Number(status === 3 && i === steps - 1));
      const expected = snapshot();
      expectedRam.set(core.ram());
      assert.equal(expected[47], target);
      assert.equal(expected[249] | 0, budget - steps);
      let expectedCounts;
      for (const [i, handle] of handles.entries()) {
        const label = [fprf, chain, force, cases, i, entry, budget].join(' ');
        reset();
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
        assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        const counts = Array.from(counters(), Number);
        if (i === 1) {
          expectedCounts = counts;
          const sums = [0, 0];
          counts.forEach((n, index) => { sums[index % 2] += n; });
          if (hits !== undefined) assert.deepEqual(sums, force ? [0, hits] : [hits, 0], label);
          inner += sums[0];
          outer += sums[1];
        } else if (i === 3 || i === 5) {
          if (i === 5) ++composed;
          assert.deepEqual(counts, expectedCounts, label);
        } else {
          assert.ok(counts.every(n => !n), label);
        }
      }
      ++cases;
      if (force) ++forcedCases;
      return expected;
    }
    return {run, cpp, fp};
  }

  // Compose the two measured changes in one module. The paired return
  // goes through its private dispatcher to the scalar owner's public PC.
  // Both private bodies must retain their own signatures and indices.
  async function checkMixed() {
    const {assembleRegion:assembleMixed} = await loadPrivateFpAssembler(privateAssembler(assembler));
    const words = [0xe3e30000, 0xf3e40000, asm.blr()]; // psq_l f31,0(r3); psq_st f31,0(r4)
    const job = await translatePaired(words);
    const next = [...arithmetic, asm.b(start + 4*pairs, exit)];
    const [owner, scalar] = claimEntries([job.fragment, translate(start, next)]);
    const split = pairedBinder(census, paired, {split:true})(owner, words, job.packet);
    assert.ok(split?.fragment.cold);
    assert.equal(outlineFp(split.fragment), null);
    const mark = (fragment, slots) => instrumentSites({...fragment,
      sites:slots.map(([offset, slot]) => ({offset, address:ptr + 8*slot}))});
    const marked = {...mark(split.fragment, [[split.cold, 1], [split.hot, 0]]),
      cold:mark(split.fragment.cold, [[split.fallback, 2]])};
    const options = {...assemble, fragmentEntries:true, chain:true};
    const cpp = assembleRegion([owner, scalar], options);
    assert.deepEqual(cpp.entries, [[pc, 0], [start, 1]]);
    for (const force of [false, true]) {
      const edit = outlineFp(force ? forceOuter(scalar) : scalar);
      assert.equal(edit?.pairs, pairs);
      const counted = mark(edit.fragment, edit.sites.map((offset, i) => [offset, 3 + i%2]));
      const handles = [cpp, assembleMixed([split.fragment, scalar], options),
        assembleMixed([split.fragment, edit.fragment], options), assembleMixed([marked, counted], options)]
        .map(module => {
          assert.deepEqual(module.entries, cpp.entries);
          assert.deepEqual([module.hintsConflicting, module.hintsDropped], [0, 0]);
          const handle = core.compile(module.bytes);
          assert.ok(handle > 0);
          return handle;
        });
      function run(hits, {x, gqr = 0, budget = 100, nonfinite = false} = {}) {
        const input = state(start, {x});
        input[3] = scratch;
        input[4] = scratch + 112;
        input[38] = gqr;
        const data = new DataView(input.buffer);
        data.setFloat32(176*4, nonfinite ? Infinity : 1);
        data.setFloat32(177*4, -2);
        const reset = () => {
          core.loadState(input, pc);
          core.setDowncount(budget);
          counters().fill(0n);
        };
        reset();
        const resume = budget > words.length;
        const steps = words.length + (resume ? next.length : 0);
        for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
        const expected = snapshot();
        expectedRam.set(core.ram());
        assert.equal(expected[47], resume ? exit : start);
        assert.equal(expected[249] | 0, budget - steps);
        for (const [i, handle] of handles.entries()) {
          reset();
          const label = ['mixed', mixed, i].join(' ');
          assert.equal(core.runRegion(handle), 0, label);
          assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
          assert.deepEqual(snapshot(), expected, label);
          assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
          assert.deepEqual(Array.from(counters().subarray(0, 5), Number),
            i === 3 ? hits : [0, 0, 0, 0, 0], label);
        }
        ++mixed;
      }
      // Paired hot, numerical exit, entry fallback, inner FP, outer FP.
      if (force) run([1, 0, 0, 0, pairs]);
      else {
        run([1, 0, 0, 0, 0]);
        run([1, 0, 0, 0, 0], {x:Infinity, budget:words.length});
        run([1, 0, 0, pairs, 0], {x:Infinity});
        run([0, 1, 0, pairs, 0], {x:Infinity, nonfinite:true});
        run([0, 0, 1, pairs, 0], {x:Infinity, gqr:1 << 8});
      }
    }
  }

  function checkInstallation() {
    assert.equal(core.regionCount(), 0);
    const words = [...arithmetic, asm.blr()];
    const changed = words.with(0, words[0] ^ 2); // fadd to fsub
    const ranges = [[pc, pc + 4*words.length]];
    const original = compile(words, {chain:true});
    const replacement = compile(changed, {chain:true});

    function install(module, guest) {
      core.load(pc, bigEndian(guest));
      const hash = regionHash(address => guest[(address - pc) / 4], ranges);
      assert.ok(hash);
      assert.deepEqual(module.entries, [[pc, 0]]);
      core.queueRegion(module.bytes, [pc], [{ranges, hash}], layout);
      core.serviceRegions();
      assert.equal(core.regionCount(), 1);
    }

    function dispatch(x) {
      const input = state(exit, {x});
      const reset = () => {
        core.loadState(input, pc);
        core.setDowncount(100);
      };
      reset();
      for (let i = 0; i < words.length; ++i) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      expectedRam.set(core.ram());
      reset();
      assert.equal(core.dispatchRegion(), 1);
      assert.deepEqual(snapshot(), expected);
      assert.equal(Buffer.compare(core.ram(), expectedRam), 0);
      ++installed;
      return expected;
    }

    for (const variant of ['cpp', 'fp']) {
      core.setRegionsEnabled(true);
      core.setRegionChaining(true);
      try {
        install(original[variant], words);
        const previous = dispatch(1.5);
        dispatch(Infinity);
        core.load(pc, bigEndian(changed));
        core.invalidate(pc, 4);
        core.loadState(state(exit, {}), pc);
        core.setDowncount(100);
        const before = snapshot();
        expectedRam.set(core.ram());
        assert.equal(core.dispatchRegion(), 0);
        assert.deepEqual(snapshot(), before);
        assert.equal(Buffer.compare(core.ram(), expectedRam), 0);
        assert.equal(core.regionCount(), 0);
        ++invalidated;
        install(replacement[variant], changed);
        const fresh = dispatch(1.5);
        assert.notDeepEqual(previous.subarray(68, 70), fresh.subarray(68, 70));
      } finally {
        core.setRegionChaining(false);
        core.setRegionsEnabled(false);
        core.module._DolphinWeb_AotForgetRegionsForTest();
        assert.equal(core.regionCount(), 0);
      }
    }
  }

  try {
    // Dirty GPR stores before and between the arithmetic, an alignment
    // fault after the last FP result and an observable store after it.
    const words = [asm.addi(8, 8, 1), store(8, 0), ...arithmetic.slice(0, 12),
      asm.addi(9, 8, -4), store(9, 4), ...arithmetic.slice(12), lfd, store(9, 8), asm.blr()];
    const n = words.length;
    const {run} = compile(words, {chain:true, caller:true});
    for (const budget of [1, n - 1, n, n + 1]) run(n, 0, {budget});
    run(n, pairs, {x:Infinity});
    run(n, pairs, {x:NaN});
    run(n, pairs, {x:Infinity, y:-Infinity});
    run(n, 0, {x:-0, y:0});
    run(n, undefined, {x:Number.MIN_VALUE, y:0});
    run(n, undefined, {x:2**-130, y:0});
    run(n, undefined, {x:Number.MAX_VALUE, y:Number.MAX_VALUE});
    run(n, pairs, {x:Infinity, msr:0x2932});
    run(0, 0, {msr:0x32, status:1, target:pc});
    run(0, 0, {msr:0x2033, status:4, target:pc});
    run(0, 0, {msr:0x2932, fpscr:0x80, status:4, target:pc});
    run(0, 0, {msr:0x2932, pending:0x80, status:4, target:pc});
    const fault = run(n - 2, pairs, {x:Infinity, fault:true, status:3, target:0x600});
    assert.equal(fault[240], pc + 4*(n - 3));
    assert.equal(fault[242], scratch + 17);
    assert.equal(fault[178], 0xaaaaaaaa);

    // Guest calls, return status 3, exhausted budgets and a direct entry
    // at the caller's continuation must all survive the private call.
    run(2, 0, {entry:start, budget:2, target:pc});
    run(2, 0, {entry:start, msr:0x32, status:1, target:pc});
    run(n + 2, pairs, {entry:start, x:Infinity, budget:n + 2, target:start + 8});
    run(n + 4, pairs, {entry:start, x:Infinity, budget:n + 3});
    run(2, 0, {entry:start + 8});
    run(2, 0, {entry:start + 32, x:Infinity});
    compile(words, {force:true, caller:true, chain:true}).run(n + 4, pairs, {entry:start});

    // With FE clear, a pending synchronous fault is consumed by the
    // first FP helper. Both return its halt before the second instruction.
    const leaf = [...arithmetic, asm.blr()];
    for (const force of [false, true]) {
      const {run} = compile(leaf, {force});
      run(leaf.length, force ? pairs : 0);
      run(leaf.length, pairs, {x:Infinity});
      for (const [pending, target] of [[8, 0x300], [32, 0x600], [128, 0x700]]) {
        const trapped = run(1, 1, {x:Infinity, pending, target, status:3});
        assert.equal(trapped[240], pc);
      }
    }
    if (!fprf) await checkMixed();
    checkInstallation();
    assert.ok(inner && outer);
    assert.equal(composed, fprf ? 0 : 23);
    assert.equal(mixed, fprf ? 0 : 6);
    console.log('Dolphin FP comparisons', {fprf, outlined, refused, cases, forcedCases, inner, outer,
      installed, invalidated, composed, mixed});
  } finally {
    core.module._free(ptr);
  }
}
