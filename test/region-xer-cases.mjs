// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export function checkXer({baseline, core, modes, pc, state, compile, compare, install,
  checkNested, makeRng, randomState}) {
  const so = 0x80000000, ov = 0x40000000, ca = 0x20000000;
  const pr = 0x4000, ee = 0x8000, external = 4, decrementer = 1;
  const mtxer = 0x7ca103a6, mfxer = 0x7cc102a6; // r5 -> XER -> r6
  const addze = 0x7ce30194, cmpwi = 0x2d070000; // r7 = r3 + CA, cmpwi cr2,r7,0
  const stw = 0x90e10010, clear = 0x38a00000, blr = 0x4e800020;
  const suffix = [mfxer, addze, cmpwi, stw, clear, blr];
  const program = [mtxer, ...suffix];
  function input(value, msr = 0, pending = 0) {
    const words = state(msr, {pending});
    words[3] = 0xffffffff;
    words[5] = value;
    words[33] = ca | ov | 0x1203;
    return words;
  }
  const run = (region, code = 0) => () => assert.equal(core.runRegion(region.handle), code);

  // The control must still stop before the XER write. The candidate must
  // execute it in its own block and expose only the immediate successor.
  const inc = 0x38a50001; // addi r5,r5,1
  const control = compile([inc, ...program], pc, baseline);
  assert.ok(!control.entries.includes(pc + 4));
  baseline.loadState(input(0), pc);
  assert.equal(baseline.runRegion(control.handle), 0);
  assert.equal(baseline.pc(), pc + 4);
  const body = compile(program);
  assert.deepEqual(body.entries, [pc, pc + 4]);

  // CA and OV alone permit continuation. SO must bail out before the
  // comparison. A budget of one still completes the two-cycle writer.
  for (const mode of [0, ...modes, pr, pr | ee]) {
    for (let flags = 0; flags < 8; ++flags) {
      for (const bits of [0, 0x1fff0080, 0x1fffffff]) {
        const value = (flags << 29) | bits;
        const words = input(value, mode);
        const canonical = (value & 0xe000ff7f) >>> 0;
        for (const budget of [1, 2, 3, 1000]) {
          const exit = Boolean(value & so) || budget <= 2;
          compare(words, exit ? 1 : program.length, run(body), budget);
          const after = core.state();
          if (exit) {
            assert.equal(core.pc(), pc + 4);
            assert.equal(core.downcount(), budget - 2);
            assert.equal(after[33], canonical);
          } else {
            assert.equal(after[6], canonical);
            assert.equal(after[7], value & ca ? 0 : 0xffffffff);
            assert.equal((after[32] >>> 20) & 15, value & ca ? 2 : 8);
          }
        }
      }
    }
  }

  // SO set on entry cannot be cleared by speculating through the write.
  const refused = input(0);
  refused[33] = so;
  compare(refused, 0, run(body, 1));
  for (const pending of [decrementer, external, decrementer | external]) {
    for (const fe of modes) compare(input(ca, fe, pending), 0, run(body, 4));
    compare(input(ov, 0, pending), 1, run(body));
    assert.equal(core.state()[46], pending);
    assert.equal(core.pc(), pc + 4);
  }

  const rng = makeRng(0x5e391);
  for (let i = 0; i < 256; ++i) {
    const words = randomState(rng);
    words[5] = rng.next();
    words[33] &= ~so;
    words[36] = 0;
    words[37] = 0x2032 | rng.pick([0, ...modes]) | rng.pick([0, pr]);
    const budget = 1 + rng.below(10);
    const exit = (words[5] & so) || budget <= 2;
    compare(words, exit ? 1 : program.length, run(body), budget);
  }

  // The source is a GPR, including r0. Use the opposite SO in r5 so
  // both the committed result and the continuation depend on decoding RS.
  // Keep distinct interpreter addresses for each encoding of the writer.
  for (const rs of [0, 31]) {
    const at = pc + 0x800 + rs * 0x40;
    const writer = compile([0x7c0103a6 | (rs << 21), ...suffix], at);
    for (const value of [so, ca | ov]) {
      const words = input(value ^ so);
      words[rs] = value;
      compare(words, value === so ? 1 : program.length, run(writer), 1000, at);
    }
  }

  // r5 is dirty before the cut and dead after the suffix. Reanalysis of
  // each prefix must preserve it both before and after committing XER.
  const dirty = compile([inc, ...program]);
  assert.ok(dirty.entries.includes(pc + 4) && dirty.entries.includes(pc + 8));
  for (const value of [ca, so, ov]) {
    for (const budget of [1, 2, 3, 4, 1000]) {
      const steps = budget === 1 ? 1 : budget <= 3 || value === so ? 2 : 1 + program.length;
      compare(input(value - 1), steps, run(dirty), budget);
    }
  }
  const branch = compile([inc, 0x48000008, clear, ...program]);
  assert.ok(branch.entries.includes(pc + 12));
  compare(input(so - 1), 3, run(branch));
  compare(input(ov - 1), 2 + program.length, run(branch));

  // Rejection of the other SO writers, rfi, and the reserved Rc encoding
  // must survive the new exception for a canonical mtxer.
  const mcrxr = 0x7d000400, addo = 0x7ce31e14, rfi = 0x4c000064;
  for (const op of [mcrxr, addo, rfi, mtxer | 1]) {
    const cut = compile([inc, op, clear, blr]);
    assert.ok(!cut.entries.includes(pc + 4));
    compare(input(0), 1, run(cut));
  }

  // Both dynamic guards in a single fragment. SO stops before mtmsr,
  // changing SE stops after it, and changing only EE reaches the store.
  const mixed = compile([mtxer, 0x7d000124, ...suffix]); // mtmsr r8
  for (const [value, change, steps] of [[so, ee, 1], [ov, 0x400, 2], [ca, ee, 2 + suffix.length]]) {
    const words = input(value);
    words[8] = words[37] ^ change;
    compare(words, steps, run(mixed));
  }

  // Two independently installed modules. After a successful warm link
  // every guard must still refuse it on a new state or exhausted budget.
  const start = pc + 0x10000;
  const count = core.regionCount();
  install(compile([mtxer], start, core, true));
  install(compile(suffix, start + 4, core, true));
  assert.equal(core.regionCount(), count + 2);
  const dispatch = () => assert.equal(core.dispatchRegion(), 1);
  const before = core.regionChainStats().chained;
  for (const fe of [0, ...modes]) {
    compare(input(ov | ca, fe), program.length, dispatch, 1000, start);
    compare(input(so, fe), 1, dispatch, 1000, start);
    compare(input(0, fe), 1, dispatch, 2, start);
  }
  compare(input(0, 0, external), 1, dispatch, 1000, start);
  compare(refused, 0, () => assert.equal(core.dispatchRegion(), 0), 1000, start);
  assert.equal(core.regionChainStats().chained, before + 4);

  checkNested(start + 0x10000, [mtxer, blr], (leaf, end) => [
    [input(ov | ca, 0x900), 10, end, 0],
    [input(so, 0x900), 4, leaf + 4, 0],
    [input(0, 0, external), 4, leaf + 4, 0]
  ]);
}
