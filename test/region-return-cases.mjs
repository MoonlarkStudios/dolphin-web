// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

const changes = {same:0, eeOnly:0, riSetOnly:0, riSetWithEE:0, riCleared:0, other:0, changedBits:0};
const empty = {
  changes:{projected:changes, executed:changes},
  continued:0, notEntry:0, stops:0, guestReturn:0, xer:0, msr:0, budget:0, staticExit:0, unknown:0,
  xerGuard:{soOnly:0, pendingOnly:0, both:0, invalid:0, external:0, decrementer:0,
    bothInterrupts:0, otherPending:0, pendingEE:0},
  rfi:{total:0, userMode:0, sameMsr:0, eeOnly:0, otherMsr:0, translationChange:0, pending:0,
    restoredEE:0, sameTarget:0, otherTarget:0, firstTarget:0, unaligned:0, mappedTarget:0},
  executedRfi:{total:0, userMode:0, pending:0, matched:0, msrMismatch:0, npcMismatch:0}
};

export function checkReturns({baseline, core, pc, state, compile, compare, install, checkNested}) {
  assert.equal(baseline.module._DolphinGuestReturnSnapshot, undefined);
  function snapshot(reset = false) {
    core.module._DolphinGuestReturnSnapshot(Number(reset));
    const result = globalThis.dolphinReturns;
    delete globalThis.dolphinReturns;
    return result;
  }
  function expect({xerGuard, rfi, projected, ...counts}) {
    const expected = {...empty, ...counts, xerGuard:{...empty.xerGuard, ...xerGuard},
      changes:{projected:{...changes, ...projected}, executed:changes},
      rfi:{...empty.rfi, ...rfi}};
    assert.deepEqual(snapshot(), expected);
    assert.deepEqual(snapshot(), expected); // Reading must leave the window intact.
    assert.deepEqual(snapshot(true), empty);
  }
  assert.deepEqual(snapshot(true), empty);
  const addi = 0x38630001, blr = 0x4e800020, rfi = 0x4c000064;
  const mtxer = 0x7ca103a6, mtmsr = 0x7ca00124, mtlr = 0x7ca803a6; // r5
  const so = 0x80000000, ov = 0x40000000, ca = 0x20000000;
  const ee = 0x8000, pr = 0x4000, se = 0x400, external = 4, decrementer = 1;
  function input(value, mode = 0, pending = 0) {
    const words = state(mode, {pending});
    words[5] = value;
    return words;
  }

  // Compare both compiled probes to the interpreter at the first exit. The
  // public status must be identical even when a private tag crosses WASM.
  function writer(at, op) {
    const program = [op, addi, blr];
    const control = compile(program, at, baseline);
    const probe = compile(program, at);
    assert.deepEqual(probe.entries, [at, at + 4]);
    assert.deepEqual(probe.entries, control.entries);
    return (words, steps, budget = 1000, code = 0) => {
      baseline.loadState(words, at);
      baseline.setDowncount(budget);
      assert.equal(baseline.runRegion(control.handle), code);
      compare(words, steps, () => assert.equal(core.runRegion(probe.handle), code), budget, at);
      assert.deepEqual(core.state(), baseline.state());
      assert.equal(core.downcount(), baseline.downcount());
    };
  }
  const start = pc + 0x10000;
  const xer = writer(start, mtxer);
  xer(input(ov | ca), 3);
  xer(input(so), 1);
  xer(input(ov, 0, external), 1);
  xer(input(ov, 0, 0x100 | external), 1); // Performance monitor plus external interrupt
  xer(input(ca, ee, decrementer), 1);
  xer(input(so, ee, external | decrementer), 1);
  expect({continued:1, xer:5, xerGuard:{soOnly:1, pendingOnly:3, both:1,
    external:1, decrementer:1, bothInterrupts:1, otherPending:1, pendingEE:2}});

  // Budget is tested after commit and before either dynamic guard. An
  // entry refusal occurs before the region call, so it produces no return.
  xer(input(so, ee, external), 1, 1);
  xer(input(so), 1, 2);
  xer(input(0, 0x900, external), 0, 1000, 4);
  const refused = input(0);
  refused[33] = so;
  xer(refused, 0, 1000, 1);
  expect({budget:2, notEntry:1});

  const msr = writer(start + 0x100, mtmsr);
  const before = state(0)[37];
  msr(input(before | ee), 3);
  msr(input(before | se), 1);
  msr(input(before, 0, external), 1);
  msr(input(before | se), 1, 1);
  msr(input(before | ee, 0, external), 1, 1000, 3);
  assert.equal(core.pc(), 0x500);
  // The helper can take an interrupt before the completed-block budget test.
  msr(input(before | ee, 0, external), 1, 1, 3);
  assert.equal(core.pc(), 0x500);
  expect({continued:1, msr:2, budget:1, stops:2});

  // A warm link can bypass the module dispatcher. Verify both guards
  // still break the chain and one outer call accounts for each return.
  const link = start + 0x1000;
  install(compile([mtxer], link, core, true));
  install(compile([addi, blr], link + 4, core, true));
  const dispatch = () => assert.equal(core.dispatchRegion(), 1);
  core.regionStats(0);
  const chained = core.regionChainStats().chained;
  for (let i = 0; i < 2; ++i)
    compare(input(ov | ca), 3, dispatch, 1000, link);
  compare(input(so), 1, dispatch, 1000, link);
  compare(input(ca, ee, external), 1, dispatch, 1000, link);
  compare(input(so), 1, dispatch, 2, link);
  compare(refused, 0, () => assert.equal(core.dispatchRegion(), 0), 1000, link);
  assert.equal(core.regionChainStats().chained, chained + 2);
  assert.equal(core.regionStats().regionCalls, 5);
  expect({continued:2, xer:2, budget:1, xerGuard:{soOnly:1, pendingOnly:1, external:1, pendingEE:1}});

  // Calls through two intermediates unwind entirely on a guard or a
  // mismatched LR. The outer dispatcher counts the final return once.
  checkNested(start + 0x2000, [mtxer, blr], (leaf, end) => [
    [input(ov, 0x900), 10, end, 0],
    [input(so, 0x900), 4, leaf + 4, 0],
    [input(0, 0, decrementer), 4, leaf + 4, 0]
  ]);
  expect({continued:1, xer:2, xerGuard:{soOnly:1, pendingOnly:1, decrementer:1}});
  checkNested(start + 0x3000, [mtlr, blr], () => [[input(link), 5, link, 0]]);
  expect({guestReturn:1});

  // The miss observer sees a deferred rfi before execution. Keep the
  // landing PC distinct from its SRR0 target, including on repeated hits.
  const cut = start + 0x4000;
  for (const [at, op] of [[cut, rfi], [cut + 0x100, rfi | 1]]) {
    const prefix = compile([addi, op, blr], at, core, true);
    assert.ok(!prefix.entries.includes(at + 4));
    install(prefix);
  }
  core.regionStats(0);
  const missing = core.regionChainStats().noRegion;
  function land(target, change, mode = 0, pending = 0, clearRi = false) {
    const words = state(mode, {pending});
    if (clearRi) words[37] &= ~2;
    words[240] = target; // SRR0
    words[241] = words[37] ^ change; // SRR1
    compare(words, 1, dispatch, 1000, cut);
    assert.equal(core.pc(), cut + 4);
    assert.equal(core.dispatchRegion(), 0);
  }
  land(link, 0);
  land(link, ee, 0, external);
  land(cut + 1, 0x30, pr);
  compare(state(0), 1, dispatch, 1, cut); // Budget expires before lookup.
  compare(state(0), 1, dispatch, 1000, cut + 0x100); // Noncanonical encoding.
  assert.equal(core.regionChainStats().noRegion, missing + 4);
  expect({continued:4, budget:1, projected:{same:1, eeOnly:1, other:1, changedBits:0x8030},
    rfi:{total:3, userMode:1, sameMsr:1, eeOnly:1, otherMsr:1,
    translationChange:1, pending:1, restoredEE:1, firstTarget:1, sameTarget:1, otherTarget:1,
    unaligned:1, mappedTarget:2}});
  land(link, 0);
  expect({continued:1, projected:{same:1}, rfi:{total:1, sameMsr:1, firstTarget:1, mappedTarget:1}});
  land(link, 2);  // The initial MSR has RI set.
  land(link, 2, 0, 0, true);
  land(link, ee | 2, 0, 0, true);
  expect({continued:3, projected:{riCleared:1, riSetOnly:1, riSetWithEE:1, changedBits:0x8002},
    rfi:{total:3, otherMsr:3, restoredEE:1, firstTarget:1, sameTarget:2, mappedTarget:3}});
}
