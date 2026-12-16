// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

const empty = {continued:0, notEntry:0, stops:0, escaped:0, rfi:0, unknown:0,
  live:0, verified:0, guardReady:0, ready:0, sites:0, top1:0, top8:0, top64:0,
  direct:0, indirect:0, other:0, unavailable:0, frameMisses:0, depthCap:0};

export function checkUnmatched({baseline, core, pc, state, compile, compare, install}) {
  const m = core.module;
  assert.equal(baseline.module._DolphinGuestUnmatchedSnapshot, undefined);
  function snapshot(reset = false) {
    m._DolphinGuestUnmatchedSnapshot(Number(reset));
    const result = globalThis.dolphinUnmatched;
    delete globalThis.dolphinUnmatched;
    return result;
  }
  function expect(counts) {
    const expected = {...empty, ...counts};
    assert.deepEqual(snapshot(), expected);
    assert.deepEqual(snapshot(), expected); // Reading preserves the measurement window.
    assert.deepEqual(snapshot(true), empty);
  }

  const outer = pc + 0x10000, middle = outer + 0x100, leaf = middle + 0x100;
  const landing = outer + 0x1000, absent = landing + 0x100, terminal = landing + 0x200;
  const addi = 0x38630001, blr = 0x4e800020, rfi = 0x4c000064;
  baseline.setRegionsEnabled(true);
  baseline.setRegionChaining(true);
  // In a browser each CPU runs in its own worker. The upstream allocator
  // stores free funcref slots and pending fragment handles on globalThis.
  // Keep those per table when installing both engines in one Node realm.
  const slots = [], fragments = new Map();
  function inControlTable(action) {
    const {_dolphinFreeTableSlots:free, _dolphinRegionFragments:pending} = globalThis;
    globalThis._dolphinFreeTableSlots = slots;
    globalThis._dolphinRegionFragments = fragments;
    try {
      return action();
    } finally {
      globalThis._dolphinFreeTableSlots = free;
      globalThis._dolphinRegionFragments = pending;
    }
  }
  // No embedded heap addresses in these register-only modules. The emitted
  // code and entries must match even though each CPU gets its own instance.
  function pair(at, program) {
    const control = inControlTable(() => compile(program, at, baseline, true));
    const probe = compile(program, at, core, true);
    assert.deepEqual(probe.entries, control.entries);
    assert.deepEqual(probe.bytes, control.bytes);
    inControlTable(() => install(control, undefined, baseline));
    install(probe);
  }
  pair(outer, [0x48000101, addi, 0x480003f8]); // bl middle, then addi and branch out
  pair(middle, [0x7cc802a6, 0x480000fd, addi, 0x7cc803a6, blr]); // save LR in r6, bl leaf
  pair(leaf, [0x7ca803a6, blr]); // mtlr r5, blr
  pair(landing, [addi, blr]);
  pair(terminal, [rfi]);
  for (const cpu of [baseline, core]) {
    cpu.load(landing - 4, Uint8Array.of(0x4e,0x80,0x04,0x21)); // bctrl
    cpu.load(absent - 4, Uint8Array.of(0x48,0,0,1)); // bl
    cpu.regionStats(0);
  }

  function dispatch(words, steps, at, end, prepare) {
    compare(words, steps, () => {
      baseline.loadState(words, at);
      baseline.setDowncount(1000);
      assert.equal(baseline.dispatchRegion(), 1);
      assert.equal(core.dispatchRegion(), 1);
      assert.equal(core.pc(), end);
      assert.deepEqual(core.state(), baseline.state());
      assert.equal(core.downcount(), baseline.downcount());
    }, 1000, at, prepare);
  }
  function returnTo(target, steps = 5, end = target) {
    const words = state(0x900);
    words[5] = target;
    dispatch(words, steps, outer, end);
  }

  assert.deepEqual(snapshot(true), empty);
  // Both the first lookup and the warm link unwind two frames. The
  // destination is verified, but must not execute in this dispatch.
  returnTo(landing);
  returnTo(landing);
  returnTo(absent);
  returnTo(0x700); // No canonical MEM1 word at PC - 4.
  expect({escaped:4, frameMisses:8, sites:3, top1:2, top8:4, top64:4,
    live:2, verified:2, guardReady:4, ready:2, indirect:2, direct:1, unavailable:1});

  // This mismatched return skips the middle frame and is accepted by the
  // outer caller. A rejected frame need not become an escaped return.
  returnTo(outer + 4, 7, outer + 0x400);
  expect({continued:1, frameMisses:1});

  // Reverify only the three callers after a cache clear. The probe must
  // never reverify the landing site, even on a second observation.
  for (const cpu of [baseline, core]) cpu.unverifyRegions();
  const restored = state(0);
  restored[5] = restored[34];
  dispatch(restored, 2, leaf, restored[34]);
  restored[5] = middle + 8;
  dispatch(restored, 7, middle, restored[34]);
  expect({continued:2});
  returnTo(landing);
  returnTo(landing);
  expect({escaped:2, frameMisses:4, sites:1, top1:2, top8:2, top64:2,
    live:2, guardReady:2, indirect:2});

  // Successful terminal returns (9) and exceptions (2) must stay distinct
  // from bclr escapes (3). Prime derived state on both CPUs before each run.
  const setup = terminal + 0x100;
  function prime() {
    const words = state(0);
    words[5] = words[37];
    for (const cpu of [baseline, core]) {
      cpu.load(setup, Uint8Array.of(0x7c,0xa0,0x01,0x24)); // mtmsr r5
      cpu.loadState(words, setup);
      assert.equal(cpu.interpretOne(), 0);
      assert.equal(cpu.module._DolphinGuestRfiState(), 3);
    }
  }
  m._DolphinGuestRfiSnapshot(1);
  for (const mode of [0, 0x8000, 0x4000]) {
    const input = state(mode);
    input[37] &= ~2;
    input[240] = landing;
    input[241] = state(0)[37];
    dispatch(input, 1, terminal, mode === 0x4000 ? 0x700 : landing, prime);
  }
  expect({rfi:2, stops:1});
  m._DolphinGuestRfiSnapshot(0);
  assert.deepEqual(globalThis.dolphinRfi, {completed:2, slow:2, trapped:1, interpreted:0});
  delete globalThis.dolphinRfi;
  assert.equal(core.regionStats().regionCalls, 12);
  assert.equal(core.regionStats().regionStops, 1);

  // A rejected FP entry returns 1. Refusal by the mode guard occurs before
  // the call and contributes no status at all.
  const at = setup + 0x100;
  const fp = compile([0xfc22182a, blr], at);
  const lazy = state(0);
  lazy[37] &= ~0x2000;
  compare(lazy, 0, () => assert.equal(core.runRegion(fp.handle), 1), 1000, at, prime);
  compare(state(1), 0, () => assert.equal(core.runRegion(fp.handle), 4), 1000, at, prime);
  expect({notEntry:1});
}
