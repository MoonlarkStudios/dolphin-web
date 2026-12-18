// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export function checkContinuation({baseline, core, mask, modes, pc, state, compare, pair, compile, install,
  makeRng, randomState}) {
  const m = core.module;
  assert.equal(baseline.module._DolphinGuestChainForTest, undefined);
  const outer = pc + 0x10000, middle = outer + 0x100, leaf = middle + 0x100;
  const landing = outer + 0x1000, absent = landing + 0x100, lazy = landing + 0x200;
  const loop = landing + 0x300, terminal = landing + 0x500, setup = landing + 0x600;
  const addi = 0x38630001, blr = 0x4e800020, mtlr5 = 0x7ca803a6;
  pair(outer, [0x48000101, addi, 0x480003f8]); // bl middle, addi, b out
  pair(middle, [0x7cc802a6, 0x480000fd, addi, 0x7cc803a6, blr]); // save LR, bl leaf
  pair(leaf, [mtlr5, blr]);
  pair(landing, [addi, 0x480000fc]); // b absent
  pair(lazy, [0xfc22182a, 0x480000fc]); // fadd
  pair(loop, [0x48000101, addi, 0x480003f8]);
  pair(loop + 0x100, [mtlr5, blr]); // a second escape, back to loop
  pair(terminal, [0x4c000064]); // rfi
  const collide = landing + 16384 * 4; // aliases both lookup and chain slots
  pair(collide, [0x38630003, 0x480000fc]);

  function returning(target, fe = 0x900, pending = 0) {
    const words = state(fe, {pending});
    words[5] = target;
    return words;
  }

  // One candidate dispatch equals one or two control invocations. Compare
  // with the interpreter as well, including NPC and every charged cycle.
  function dispatch(words, steps, end, {at = outer, budget = 1000, resume = false,
    missed = false, stops = 0, escapes = 1, sampleEvery = 0, prepare} = {}) {
    compare(words, steps, () => {
      baseline.loadState(words, at);
      baseline.setDowncount(budget);
      assert.equal(baseline.dispatchRegion(), 1);
      if (resume) {
        assert.equal(baseline.pc(), (words[5] & ~3) >>> 0);
        assert.equal(baseline.dispatchRegion(), Number(!missed));
      }
      const profiling = sampleEvery !== null;
      if (profiling) core.regionStats(sampleEvery);
      m._DolphinWeb_RegionCallStats(Number(profiling));
      try {
        m._DolphinWeb_RegionCallDepthForTest(9); // never inherit an old stack
        assert.equal(core.dispatchRegion(), 1);
        assert.equal(core.pc(), end);
        assert.deepEqual(core.state(), baseline.state());
        assert.equal(core.downcount(), baseline.downcount());
        assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1), 0);
        const ptr = m._DolphinWeb_RegionCallStats(-1) >>> 0;
        const calls = new Uint32Array(m.HEAPU8.buffer, ptr, 6);
        assert.equal(calls[3], profiling ? escapes : 0);
        const stats = core.regionStats();
        if (!profiling) {
          assert.equal(stats.regionCalls, 0);
          assert.equal(stats.regionCycles, 0);
          return;
        }
        assert.equal(stats.sampleEvery, sampleEvery);
        assert.ok(Number.isFinite(stats.regionTimeMs) && stats.regionTimeMs >= 0);
        assert.equal(stats.regionCalls, 1 + Number(resume));
        assert.equal(stats.regionNotEntry, Number(missed));
        assert.equal(stats.regionStops, stops);
        assert.equal(stats.regionCycles, budget - core.downcount());
      } finally {
        m._DolphinWeb_RegionCallStats(0);
      }
    }, budget, at, prepare);
  }

  // A stats request latches for the lifetime of the test CPU. First
  // exercise the uninstrumented path used by paced gameplay, then clock
  // both invocations, before switching to the usual counter-only checks.
  for (const sampleEvery of [null, 1]) {
    // Hot hits and two owners of the same direct-mapped slot. If the
    // first entry uses another PC's fragment, r3 and the next PC differ.
    for (const at of [landing, landing, collide, collide, landing])
      dispatch(state(0), 2, at + 0x100, {at, escapes:0, sampleEvery});
    dispatch(returning(landing), 7, absent, {resume:true, sampleEvery});
    dispatch(returning(loop), 8, loop, {resume:true, escapes:2, sampleEvery});
    dispatch(returning(absent), 5, absent, {sampleEvery});
  }

  // Resolve without invoking the result. The hook signs the actual
  // function-table index negative on a full lookup. Even a refused hit
  // must leave the entire CPU state and cycle budget alone.
  const cache = 1 << 18, fragments = 1 << 16;
  function lookup(at, bits, words = state(0), budget = 1000, reason = 'chained') {
    let handle;
    compare(words, 0, () => {
      const before = core.regionChainStats();
      m._SetCachedInterpreterDisableMask(bits);
      try {
        handle = m._DolphinGuestChainForTest();
      } finally {
        m._SetCachedInterpreterDisableMask(mask);
      }
      assert.equal(core.pc(), at);
      assert.equal(core.regionChainStats()[reason], before[reason] + 1);
      assert.equal(handle !== 0, reason === 'chained');
    }, budget, at);
    return handle;
  }

  const fragment = lookup(landing, mask & ~cache);
  assert.ok(fragment < 0);
  assert.equal(Math.abs(lookup(landing, mask)), -fragment);
  // A disabled cache cannot pre-fill a slot or evict its current owner.
  const other = lookup(collide, mask & ~cache);
  assert.notEqual(fragment, other);
  assert.equal(lookup(landing, mask), -fragment);
  assert.equal(lookup(collide, mask), other);
  assert.equal(lookup(collide, mask), -other);
  assert.equal(lookup(landing, mask), fragment);
  assert.equal(lookup(landing, mask), -fragment);

  // Change the target policy with a warm entry and no code invalidation.
  const moduleEntry = lookup(landing, mask & ~(fragments | cache));
  assert.ok(moduleEntry < 0);
  assert.notEqual(fragment, moduleEntry);
  assert.equal(lookup(landing, mask & ~fragments), moduleEntry);
  assert.equal(lookup(landing, mask & ~fragments), -moduleEntry);
  assert.equal(lookup(landing, mask), fragment);
  assert.equal(lookup(landing, mask), -fragment);

  const noIr = state(0), noDr = state(0), so = state(0);
  noIr[37] &= ~0x20;
  noDr[37] &= ~0x10;
  so[33] = 0x80000000;
  for (const bits of [mask, mask & ~cache]) {
    lookup(absent, bits, state(0), 1000, 'noRegion');
    for (const budget of [-1, 0]) lookup(landing, bits, state(0), budget, 'outOfTime');
    for (const words of [noIr, noDr, so, state(1), state(0x900, {fpscr:128}), state(0x900, {pending:4})])
      lookup(landing, bits, words, 1000, 'refused');
    for (const enable of [core.setRegionsEnabled, core.setRegionChaining]) {
      enable(false);
      try { lookup(landing, bits, state(0), 1000, 'refused'); }
      finally { enable(true); }
    }
  }
  assert.equal(lookup(landing, mask), -fragment);

  for (const fe of [0, ...modes]) {
    dispatch(returning(landing, fe), 7, absent, {resume:true});
    dispatch(returning(absent, fe), 5, absent);
    // The return to the outer caller skips a frame but never escapes.
    dispatch(returning(outer + 4, fe), 7, outer + 0x400, {escapes:0});
    // A second escape must yield to the interpreter loop even with ample budget.
    dispatch(returning(loop, fe), 8, loop, {resume:true, escapes:2});
  }

  // Test different incoming GPRs, masked LR bits, carry/overflow and
  // conditional state. A resumed invocation must use the actual PC.
  const rng = makeRng(0x5c01);
  for (let i = 0; i < 128; ++i) {
    const words = randomState(rng);
    words[33] &= 0x7fffffff; // SO clear
    words[36] = 0;
    words[37] = 0x2032 | rng.pick([0, ...modes]);
    words[5] = landing + (i & 3);
    dispatch(words, 7, absent, {resume:true});
  }

  // Exhaust the slice in the last block of each call, then leave one cycle.
  // Each mtlr costs two cycles, so the first escape requires more than
  // six cycles and the second more than ten. A block can overshoot zero.
  for (const budget of [4, 5, 6])
    dispatch(returning(landing), 5, landing, {budget, escapes:0});
  for (const budget of [7, 8])
    dispatch(returning(landing), 7, absent, {budget, resume:true});
  for (const budget of [8, 9, 10, 11])
    dispatch(returning(loop), 8, loop, {budget, resume:true, escapes:budget > 10 ? 2 : 1});

  // An interrupt masked by EE still requires normal dispatch. FE is off,
  // so the initial region-entry check alone cannot enforce this.
  for (const pending of [1, 4, 5]) dispatch(returning(landing, 0, pending), 5, landing);
  const noFp = returning(lazy);
  noFp[37] &= ~0x2000;
  dispatch(noFp, 5, lazy, {resume:true, missed:true});
  // Refusal by the very first invocation must fall back to the block
  // path with the complete guest state and budget untouched.
  compare(noFp, 0, () => {
    core.regionStats(0);
    assert.equal(core.dispatchRegion(), 0);
    assert.equal(core.regionStats().regionNotEntry, 1);
  }, 1000, lazy);

  // Exercise the redispatch switch, the slow lookup and module entry.
  try {
    m._SetCachedInterpreterDisableMask(mask | (1 << 15));
    dispatch(returning(landing), 5, landing);
    for (const bits of [mask, mask & ~fragments, mask & ~cache, mask & ~(fragments | cache), mask]) {
      m._SetCachedInterpreterDisableMask(bits);
      dispatch(returning(landing), 7, absent, {resume:true});
    }
  } finally {
    m._SetCachedInterpreterDisableMask(mask);
  }

  // Restore derived state separately before interpreter and compiled runs.
  for (const cpu of [baseline, core])
    cpu.load(setup, Uint8Array.of(0x7c,0xa0,0x01,0x24, 0x7c,0x00,0x02,0x64)); // mtmsr r5, tlbie
  function prime() {
    const words = state(0);
    words[5] = words[37];
    for (const cpu of [baseline, core]) {
      cpu.loadState(words, setup);
      assert.equal(cpu.interpretOne(), 0);
      assert.equal(cpu.module._DolphinGuestPageTablePending(), 0);
    }
  }
  function defer() {
    prime();
    const words = state(0);
    words[37] &= ~0x10;
    for (const cpu of [baseline, core]) {
      cpu.loadState(words, setup + 4);
      assert.equal(cpu.interpretOne(), 0);
      assert.equal(cpu.module._DolphinGuestPageTablePending(), 1);
    }
  }
  dispatch(returning(landing), 5, landing, {prepare:defer});

  // A terminal return or synchronous trap must never take the new edge.
  for (const user of [false, true]) {
    const words = state(user ? 0x4000 : 0);
    words[37] &= ~2;
    words[240] = landing;
    words[241] = state(0)[37];
    const end = user ? 0x700 : landing;
    dispatch(words, 1, end, {at:terminal, prepare:prime, stops:Number(user), escapes:0});
    words[5] = terminal;
    dispatch(words, 6, end, {resume:true, prepare:prime, stops:Number(user)});
  }

  // Warm the lookup, clear verification and reverify only the callers.
  // The continuation must not reverify a target or follow a stale handle.
  dispatch(returning(landing), 7, absent, {resume:true, prepare:prime});
  for (const cpu of [baseline, core]) cpu.unverifyRegions();
  for (const bits of [mask, mask & ~cache]) lookup(landing, bits, state(0), 1000, 'refused');
  const restored = state(0);
  restored[5] = restored[34];
  dispatch(restored, 2, restored[34], {at:leaf, escapes:0});
  restored[5] = middle + 8;
  dispatch(restored, 7, restored[34], {at:middle, escapes:0});
  dispatch(returning(landing), 5, landing);
  dispatch(returning(landing), 5, landing);
  dispatch(state(0), 2, absent, {at:landing, escapes:0});
  dispatch(returning(landing), 7, absent, {resume:true});
  for (const cpu of [baseline, core]) {
    cpu.load(landing, Uint8Array.of(0x38,0x63,0,2));
    cpu.invalidate(landing, 4);
  }
  for (const bits of [mask, mask & ~cache]) lookup(landing, bits, state(0), 1000, 'refused');
  dispatch(returning(landing), 5, landing);
  // Verification must drop the old module, including its real fragment
  // slot. Keep the candidate's table isolated from the control engine.
  const free = () => globalThis._dolphinFreeTableSlots?.length ?? 0;
  const before = free();
  assert.equal(core.dispatchRegion(), 0);
  assert.ok(free() > before);
  const released = free();

  // Reuse freed slots with different code and the same entry PC. The
  // module dispatcher remains an exact fallback even with a warm slot.
  install(compile([0x38630002, 0x480000fc], landing, core, true));
  assert.ok(free() < released);
  try {
    for (const bits of [mask, mask & ~fragments, mask])
      compare(state(0), 2, () => {
        m._SetCachedInterpreterDisableMask(bits);
        assert.equal(core.dispatchRegion(), 1);
        assert.equal(core.state()[3], 2);
      }, 1000, landing);
  } finally {
    m._SetCachedInterpreterDisableMask(mask);
  }
}
