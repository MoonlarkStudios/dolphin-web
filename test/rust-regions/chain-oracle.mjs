// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {censusPath} from './routes.mjs';

// Keep installed modules, the chain cache and their counters off the core
// used by the other oracles. The caller and callee never share an assembler
// group, so even a successful guest call must pass through the exit stub.
export async function checkCallChain({loadAotCore, pc, asm, bigEndian, mask, assembleRegion, helpers, regionHash}) {
  const core = await loadAotCore();
  const m = core.module;
  m._SetCachedInterpreterDisableMask(mask);
  const base = m._DolphinWeb_AotTestSetUp() >>> 0;
  const layout = m._malloc(16) >>> 0;
  m._DolphinWeb_JitStateLayout(layout);
  const npc = base + new Uint32Array(m.HEAPU8.buffer, layout, 4)[1];
  m._free(layout);
  assert.ok(base && npc > base);
  const snapshot = () => ({state:core.state(), budget:core.downcount(), npc:new Uint32Array(m.HEAPU8.buffer, npc, 1)[0]});
  const module = new WebAssembly.Module(readFileSync(censusPath));
  const target = pc + 0x100, exit = pc + 0x400;
  const caller = [asm.addi(7, 7, 1), asm.bl(pc + 4, target), asm.addi(4, 7, 11), asm.b(pc + 12, exit)];
  const callee = [asm.addi(7, 7, 4), asm.blr()];
  const changed = [asm.addi(7, 7, -3), asm.blr()];
  const input = new Uint32Array(248);
  input[7] = 12;
  input[34] = exit;
  input[37] = 0x2032;

  for (const fprf of [0, 1]) {
    m._DolphinWeb_SetFprfForTest(fprf);
    const probe = createCensus(m, module, instrumentFragment, 'calls');
    const empty = probe.snapshot();
    assert.ok(Object.values(empty).every(n => n === 0));
    let cases = 0;

    function install(at, words, counted) {
      core.load(at, bigEndian(words));
      core.loadState(input, at);
      const ranges = [[at, at + words.length * 4]];
      const hash = regionHash(address => words[(address - at) / 4], ranges);
      assert.ok(hash);
      const source = core.translate(at, {ranges, mask});
      assert.ok(source);
      assert.deepEqual(source.entries, at === pc ? [pc, pc + 8] : [target]);
      const group = counted ? probe.instrumentGroup([source]) : [source];
      if (counted) assert.notEqual(group[0], source);
      const {bytes} = assembleRegion(group, {helpers, pcOffset:core.pcOffset, memoryPages:core.memoryPages,
        chain:true, fragmentEntries:true});
      core.queueRegion(bytes, source.entries, [{ranges, hash}]);
      core.serviceRegions();
    }

    function compare(counted, name, steps, expected, {budget = 100, chains = 0, end = target} = {}) {
      const reset = () => {
        core.loadState(input, pc);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const reference = snapshot();
      assert.equal(core.pc(), end, name);
      reset();
      const before = probe.snapshot();
      const chain = core.regionChainStats().chained;
      assert.equal(core.dispatchRegion(), 1, name);
      assert.equal(core.regionChainStats().chained - chain, chains, name);
      assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1), 0, name);
      assert.deepEqual(snapshot(), reference, name);
      const hits = difference(before, probe.snapshot(), 'calls');
      assert.deepEqual(hits, counted ? {...empty, activations:1, ...expected} : empty, name);
      ++cases;
      return reference;
    }

    function clear() {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(), 0);
    }

    try {
      for (const counted of [false, true]) {
        assert.equal(core.regionCount(), 0);
        core.setRegionsEnabled(true);
        core.setRegionChaining(true);
        install(pc, caller, counted);
        install(target, callee, counted);
        assert.equal(core.regionCount(), 3); // Two caller entries and the callee.
        const matched = {activations:2, stub:1, marked:1, missed:1, returned:1, stubResumed:1};
        const unlinked = {stub:1, propagated:1};
        const linked = {chains:1, end:exit};
        const run = (...args) => compare(counted, ...args);
        assert.equal(run('first lookup', 6, matched, linked).state[4], 28);
        run('repeat lookup', 6, matched, linked);
        run('caller budget', 2, {}, {budget:2});
        run('callee budget', 4, {activations:2, ...unlinked}, {budget:3, chains:1, end:pc + 8});
        core.setRegionChaining(false);
        run('disabled', 2, unlinked);
        core.setRegionChaining(true);
        run('enabled again', 6, matched, linked);

        // A stale target cannot satisfy the cached chain. A direct dispatch
        // then checks the guest code hash and removes the old mapping.
        core.load(target, bigEndian(changed));
        core.invalidate(target, 4);
        const stopped = run('invalidated', 2, unlinked);
        const before = probe.snapshot();
        assert.equal(core.dispatchRegion(), 0);
        assert.deepEqual(snapshot(), stopped);
        assert.deepEqual(probe.snapshot(), before);
        assert.equal(core.regionCount(), 2);
        run('missing callee', 2, unlinked);
        install(target, changed, counted);
        assert.equal(core.regionCount(), 3);
        assert.equal(run('replacement', 6, matched, linked).state[4], 21);
        clear();
      }
      const report = probe.report();
      assert.equal(report.inspected, 3);
      assert.equal(report.callRelocations, 1);
      assert.equal(report.sites.stub, 1);
      assert.equal(report.sites.stubResumed, 1);
      const counts = probe.snapshot();
      assert.equal(counts.stubResumed, 4);
      console.log('Dolphin chained call comparisons', {fprf, cases, counts});
    } finally {
      // Drop the dispatcher mappings and cached handles before freeing
      // memory referenced by instrumented code, including on failure.
      clear();
      probe.release();
    }
  }
}
