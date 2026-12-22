// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic guest code. Exercise the same installed destinations through
// the pinned C++ helper, the optimized stub and its instrumented variant.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {stubAssembler} from './chain-stub.mjs';

const cacheBit = 1 << 18, fragmentBit = 1 << 16;
const translated = 0x2032;
// Pinned layout: MSR, feature flags and SPR_HID2 (SPR 920).
const msrOffset = 736, featureOffset = 744, hid2Offset = 832 + 4*920;

// Enter the stub with an already published state. The outer dispatcher
// rejects several modes before a normal guest block can reach its exit.
// This isolated, never-installed body writes r9 into a guard field before
// the transfer to test the stub itself against a warm, installed slot.
function guardProbe(entry, offset) {
  const code = Uint8Array.of(
    0, 0x20, 0, 0x20, 0, 0x28, 2, 56, 0x36, 2, 128 | (offset & 127), offset >>> 7,
    0x20, 0, 0x12, 128, 128, 128, 128, 0, 0x0b);
  return {entry, entries:[entry], code, relocs:[{kind:'jump', targetPc:0, offset:15}]};
}

export async function checkChainStub({loadAotCore, pc, asm, bigEndian, mask, regionHash, coreAssembleOptions}) {
  const core = await loadAotCore(pathToFileURL('libretro-build/browser-probe-region-analysis/'));
  const m = core.module;
  assert.equal(typeof m._DolphinWeb_AotAnalysisForTest, 'function');
  assert.ok((mask & cacheBit) && (mask & fragmentBit));
  m._SetCachedInterpreterDisableMask(mask);
  m._DolphinWeb_SetFusedMadd(1);
  const base = m._DolphinWeb_AotTestSetUp() >>> 0;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(base && assemble.chain && core.regionChainStats());
  const options = {...assemble, fragmentEntries:true};
  const capture = () => ({state:core.state(), budget:core.downcount(),
    npc:new Uint32Array(m.HEAPU8.buffer, base + 4, 1)[0]});
  const ram = new Uint8Array(core.ram().length);
  const callee = pc + 0x100, nested = pc + 0x200, exit = pc + 0x400;
  // Slot = (pc >> 2) & 16383. Equal slot numbers must not alias PCs.
  const fault = pc + 0x300, nestedFault = pc + 0x500;
  const other = callee + 0x10000, absent = callee + 0x20000;
  const caller = [asm.addi(7, 7, 1), asm.bctr()];
  const wrapper = (at, dest) => [asm.addi(7, 7, 1), asm.bl(at + 4, dest),
    asm.addi(8, 7, 2), asm.b(at + 12, exit)];
  const mfmsr = (31 << 26) | (5 << 21) | (83 << 1); // privileged in user mode
  const store = ((36 << 26) | (7 << 21) | (3 << 16)) >>> 0;
  const leaf = imm => [asm.addi(7, 7, imm), store, asm.blr()];

  // Start with instrumented code so the first lookup also covers lazy
  // allocation of the core's chain cache. Never reuse an installed module
  // across code-generation or floating-point modes.
  for (const mode of ['hits', 'control', 'timing']) {
    for (const fprf of [0, 1]) {
      m._DolphinWeb_SetFprfForTest(fprf);
      const {assembleRegion, snapshot} = await stubAssembler(m, mode);
      const layout = m._DolphinWeb_AotLayoutHash() >>> 0;
      assert.equal(layout, fprf ? 0x9ad4b883 : 0x225b3795);
      let cases = 0, probes = 0;
      const input = new Uint32Array(248);
      input[3] = 0x80100028;
      input[7] = 12;
      input[37] = translated;
      input.fill(0xabababab, 176, 240);

      function install(entry, words) {
        core.load(entry, bigEndian(words));
        core.loadState(input, entry);
        const ranges = [[entry, entry + 4*words.length]];
        const hash = regionHash(at => words[(at - entry) / 4], ranges);
        const fragment = core.translate(entry, {ranges, mask});
        assert.ok(fragment && hash);
        const call = entry === nested || entry === nestedFault;
        if (call) assert.ok(fragment.relocs.some(r => r.kind === 'call' &&
          r.targetPc === (entry === nested ? callee : fault)));
        const group = assembleRegion([{...fragment, layout}], options);
        assert.deepEqual(group.entries.map(([at]) => at), call ? [entry, entry + 8] : [entry]);
        assert.deepEqual([group.hintsDropped, group.hintsConflicting], [0, 0]);
        core.queueRegion(group.bytes, fragment.entries, [{ranges, hash}], layout);
        core.serviceRegions();
      }

      function stats() {
        const {chained, outOfTime, noRegion, refused} = core.regionChainStats();
        const values = [chained, outOfTime, noRegion, refused];
        if (mode === 'hits') {
          const bins = snapshot();
          values.push(bins.hit, bins.miss, bins.refused);
        }
        return values;
      }

      // The C++ API counts all successful transfers and distinguishes the
      // three ways to stop. The optional stub bins separate inline hits
      // from successful delegated lookups and combine the zero returns.
      function checkStats(before, {hit = 0, miss = 0, time = 0, missing = 0, refused = 0}, label) {
        const expected = [hit + miss, time, missing, refused];
        if (mode === 'hits') expected.push(hit, miss, time + missing + refused);
        assert.deepEqual(stats().map((n, i) => n - before[i]), expected, label);
      }

      function compare(name, steps, counts, {entry = pc, target = callee, lr = exit, budget = 32,
          msr = translated, fpscr = 0, so = false, trap = false} = {}) {
        const label = [mode, fprf, name].join(' ');
        const reset = () => {
          input[33] = so ? 0x80000000 : 0;
          input[34] = lr + 3;
          input[35] = target + 3;
          input[36] = fpscr;
          input[37] = msr;
          core.loadState(input, entry);
          core.setDowncount(budget);
        };
        reset();
        for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), Number(trap && i === steps-1), label);
        const reference = capture();
        ram.set(core.ram());
        reset();
        const before = stats();
        assert.equal(core.dispatchRegion(), Number(steps > 0), label);
        assert.deepEqual(capture(), reference, label);
        assert.equal(Buffer.compare(core.ram(), ram), 0, label);
        assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        checkStats(before, counts, label);
        ++cases;
        return reference.state;
      }

      function checkGuards() {
        const handles = new Map();
        for (const offset of [msrOffset, featureOffset, hid2Offset]) {
          const handle = core.compile(assembleRegion([guardProbe(callee, offset)], options).bytes);
          assert.ok(handle > 0);
          handles.set(offset, handle);
        }
        function refuse({msr = translated, fpscr = 0, so = false, pending = 0, budget = 32,
            offset = msrOffset, time = false} = {}) {
          const label = [mode, fprf, 'stub guard', offset, msr, fpscr, so, pending, budget].join(' ');
          const state = input.slice();
          const field = new Uint32Array(m.HEAPU8.buffer, base + offset, 1);
          state[9] = offset === hid2Offset ? 0 : offset === featureOffset ? field[0] | 4 : msr;
          state[33] = so ? 0x80000000 : 0;
          state[36] = fpscr;
          state[37] = translated;
          state[46] = pending;
          core.loadState(state, callee);
          core.setDowncount(budget);
          const expected = capture();
          expected.state[37] = msr;
          ram.set(core.ram());
          const before = stats();
          const previous = field[0];
          try {
            assert.equal(core.runRegion(handles.get(offset)), 0, label);
            assert.equal(field[0], state[9], label);
            assert.deepEqual(capture(), expected, label);
            assert.equal(Buffer.compare(core.ram(), ram), 0, label);
            checkStats(before, time ? {time:1} : {refused:1}, label);
          } finally {
            field[0] = previous;
          }
          ++probes;
        }
        for (const budget of [-1, 0]) refuse({budget, time:true});
        refuse({offset:featureOffset}); // performance monitor enabled
        refuse({offset:hid2Offset}); // LSQE clear
        refuse({msr:0x2033}); // LE
        refuse({msr:0x2012}); // IR off
        refuse({msr:0x2022}); // DR off
        refuse({so:true});
        for (const fe of [0x100, 0x800, 0x900]) {
          const msr = translated | fe;
          refuse({msr, fpscr:0x80});
          refuse({msr, fpscr:0x40000000});
          refuse({msr, pending:8});
        }
        core.setRegionsEnabled(false);
        refuse();
        core.setRegionsEnabled(true);
        core.setRegionChaining(false);
        refuse({budget:0}); // disabled takes priority over downcount
        core.setRegionChaining(true);
      }

      const hit = {hit:1, missing:1}, miss = {miss:1, missing:1};
      assert.equal(core.regionCount(), 0);
      core.setRegionsEnabled(true);
      core.setRegionChaining(true);
      try {
        install(pc, caller);
        install(callee, leaf(4));
        install(other, leaf(19));
        install(nested, wrapper(nested, callee));
        install(fault, [mfmsr, asm.blr()]);
        install(nestedFault, wrapper(nestedFault, fault));
        assert.equal(core.regionCount(), 8);
        assert.equal(compare('initial', 5, miss)[7], 17);
        compare('repeat', 5, hit);
        for (const budget of [-1, 0, 1, 2]) compare('caller budget', 2, {}, {budget});
        for (const budget of [3, 4, 5]) compare('callee budget', 5, {hit:1}, {budget});
        compare('positive budget', 5, hit, {budget:6});
        compare('nested', 7, hit, {entry:nested});
        compare('nested budget', 5, {hit:1}, {entry:nested, budget:5});
        compare('little endian', 0, {}, {msr:0x2033});
        compare('SO set', 0, {}, {so:true});
        compare('FE allowed', 5, hit, {msr:0x2932});
        compare('FE refused', 0, {}, {msr:0x2932, fpscr:0x80});
        compare('fault first', 3, {miss:1}, {target:fault, msr:0x6032, trap:true});
        compare('fault cached', 3, {hit:1}, {target:fault, msr:0x6032, trap:true});
        compare('nested fault', 3, {hit:1}, {entry:nestedFault, msr:0x6032, trap:true});
        // Two- and three-cycle blocks alternate. Only the first backedge
        // needs to resolve the caller, and exhaustion skips the final stub.
        compare('backedge', 12, {hit:3, miss:1}, {lr:pc, budget:12});
        compare('cached loop', 35, {hit:13}, {lr:pc, budget:34});
        checkGuards();
        compare('re-enabled', 5, hit);
        core.setRegionChaining(false);
        compare('chain off', 2, {refused:1});
        assert.equal(core.regionChainStats().enabled, 0);
        core.setRegionChaining(true);
        compare('chain on', 5, {hit:1}, {budget:5});
        assert.equal(core.regionChainStats().enabled, 1);

        m._SetCachedInterpreterDisableMask(mask & ~cacheBit);
        compare('cache off', 5, miss);
        compare('cache still off', 5, miss);
        m._SetCachedInterpreterDisableMask(mask);
        compare('cache on', 5, hit);
        m._SetCachedInterpreterDisableMask(mask & ~fragmentBit);
        compare('dispatcher handles', 5, miss);
        compare('cached dispatcher', 5, hit);
        m._SetCachedInterpreterDisableMask(mask);
        compare('fragment handles', 5, miss);
        compare('cached fragment', 5, hit);
        compare('unmapped alias', 2, {missing:1}, {target:absent});
        assert.equal(compare('mapped alias', 5, miss, {target:other})[7], 32);
        compare('cached alias', 5, hit, {target:other});
        compare('evicted', 5, miss);
        compare('refilled', 5, hit);

        core.unverifyRegions();
        compare('unverified', 2, {refused:1});
        compare('verify callee', 3, {missing:1}, {entry:callee});
        compare('new epoch', 5, miss);
        compare('verified', 5, hit);

        const replacement = leaf(-3);
        core.load(callee, bigEndian(replacement));
        core.invalidate(callee, 4);
        compare('invalidated', 2, {refused:1});
        compare('stale target', 0, {}, {entry:callee});
        assert.equal(core.regionCount(), 7);
        compare('dropped', 2, {missing:1});
        install(callee, replacement);
        assert.equal(core.regionCount(), 8);
        assert.equal(compare('replacement', 5, miss)[7], 10);
        compare('cached replacement', 5, hit);
        console.log('Dolphin region chain stub comparisons', {mode, fprf, cases, probes});
      } finally {
        m._SetCachedInterpreterDisableMask(mask);
        core.setRegionChaining(false);
        core.setRegionsEnabled(false);
        m._DolphinWeb_AotForgetRegionsForTest();
        assert.equal(core.regionCount(), 0);
      }
    }
  }
}
