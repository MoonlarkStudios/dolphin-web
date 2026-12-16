// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

// The interpreter and candidate each start from the same register file,
// scratch memory, PC and cycle budget. Compare at the first exit because
// re-entering the interpreter could hide an early bailout.
export function checkMsr({baseline, core, mask, modes, pc, state, compile, compare, install, makeRng, randomState}) {
  const ee = 0x8000, pr = 0x4000, fp = 0x2000, se = 0x400, dr = 0x10;
  const external = 4, decrementer = 1, fex = 0x40000000;
  const addi = 0x38630001, mtmsr5 = 0x7ca00124, blr = 0x4e800020;
  const suffix = [0x90610010, 0x38600000, blr]; // Store r3 to scratch, then overwrite r3.
  const program = [addi, mtmsr5, ...suffix];
  assert.ok(mask & (1 << 27));
  const control = compile(program, pc, baseline);
  baseline.loadState(state(0), pc);
  assert.equal(baseline.runRegion(control.handle), 0);
  assert.equal(baseline.pc(), pc + 4);

  const body = compile(program);
  assert.ok(body.entries.includes(pc + 8), 'expected a block past mtmsr');
  function input(msr, change = 0, options) {
    const words = state(msr, options);
    words[3] = 0x12345678;
    words[5] = words[37] ^ change;
    return words;
  }
  const run = (region, code = 0) => () => assert.equal(core.runRegion(region.handle), code);
  for (const fe of [0, ...modes]) {
    for (const initial of [fe, fe | ee]) {
      for (const change of [0, ee]) {
        const words = input(initial, change);
        // These two single-cycle ops form one indivisible compiled block.
        for (const budget of [1, 2, 3, 1000]) {
          compare(words, budget <= 2 ? 2 : program.length, run(body), budget);
          assert.equal(core.pc(), budget <= 2 ? pc + 8 : words[34]);
        }
      }
    }
    for (const change of [fp, dr, se, pr, 0x100, 0x800, 0x900, ee | dr, ee | 0x100]) {
      compare(input(fe, change), 2, run(body));
      assert.equal(core.pc(), pc + 8);
    }
    // Privilege is checked against the old MSR, even when the new one
    // would be privileged. Compare the saved exception state as well.
    compare(input(fe | pr, pr), 2, run(body, 3));
    assert.equal(core.pc(), 0x700);
  }

  for (const pending of [external, decrementer, external | decrementer]) {
    for (const fe of modes)
      compare(input(fe, ee, {pending}), 0, run(body, 4)); // FE entry refuses even a masked interrupt.
    // EE still clear: XOR alone would accept a no-op and run the store.
    for (const initial of [0, ee]) {
      compare(input(initial, initial, {pending}), 2, run(body));
      assert.equal(core.pc(), pc + 8);
      assert.equal(core.state()[46], pending);
    }
    compare(input(0, ee, {pending}), 2, run(body, 3));
    assert.equal(core.pc(), pending & external ? 0x500 : 0x900);
  }
  for (const fe of modes) {
    compare(input(0, fe, {fpscr:fex}), 2, run(body, 3));
    assert.equal(core.pc(), 0x700);
  }

  // Dirty registers and scratch RAM catch a prefix whose writeback was
  // discarded because a later block overwrites the same register.
  const rng = makeRng(0x5e183);
  for (let i = 0; i < 256; ++i) {
    const fe = rng.pick([0, 0, ...modes]);
    const pending = rng.pick([0, 0, 0, external, decrementer, external | decrementer]);
    const change = rng.pick([0, ee, ee, fp, se, dr, 0x100, ee | 0x800]);
    const words = randomState(rng);
    words[33] = words[36] = 0; // Clear XER and FPSCR for region admission.
    words[37] = 0x2032 | fe | rng.pick([0, ee]);
    words[5] = words[37] ^ change;
    words[46] = pending;
    const budget = 1 + rng.below(8);
    const refused = fe && pending;
    const taken = pending && (words[5] & ee);
    const exited = pending || (change & ~ee) || budget <= 2;
    compare(words, refused ? 0 : exited ? 2 : program.length,
      run(body, refused ? 4 : taken ? 3 : 0), budget);
  }

  // A real tlbie under DR=0 defers a page-table update. Resetting the
  // oracle words leaves it pending until mtmsr writes a state with DR=1.
  const tlbie = pc + 0x400;
  const deferred = () => core.module._DolphinGuestPageTablePending();
  core.load(tlbie, Uint8Array.of(0x7c, 0x00, 0x02, 0x64));
  compare(input(0x900, ee), program.length, () => {
    assert.equal(deferred(), 1);
    run(body)();
    assert.equal(deferred(), 0);
  }, 1000, pc, () => {
    assert.equal(deferred(), 0);
    const words = state(0);
    words[37] &= ~dr;
    core.loadState(words, tlbie);
    assert.equal(core.interpretOne(), 0);
    assert.equal(core.pc(), tlbie + 4);
    assert.equal(deferred(), 1);
  });

  // Save MSR into r5, clear EE in r6, mask and restore in the same region.
  const pair = compile([0x7ca000a6, 0x54a6045e, 0x7cc00124, addi, mtmsr5, ...suffix]);
  assert.ok(pair.entries.includes(pc + 12) && pair.entries.includes(pc + 20));
  for (const fe of [0, ...modes])
    compare(input(fe | ee), 5 + suffix.length, run(pair));

  // A branch reaches mtmsr with dirty state from a previous block. The
  // interrupt must charge both blocks and preserve the preceding addi.
  const jump = compile([addi, 0x48000008, 0x38600000, mtmsr5, ...suffix]);
  assert.ok(jump.entries.includes(pc + 12));
  compare(input(0, ee, {pending:external}), 3, run(jump, 3));
  assert.equal(core.state()[240], pc + 16); // SRR0 is the resume address.

  // In a live installation the only way to reach the store within one
  // dispatch is a chain. Warm the link, then exercise refusals on it.
  const start = pc + 0x10000;
  const first = compile([addi, mtmsr5], start, core, true);
  const second = compile(suffix, start + 8, core, true);
  const count = core.regionCount();
  install(first);
  install(second);
  assert.equal(core.regionCount(), count + 2);
  const dispatch = () => assert.equal(core.dispatchRegion(), 1);
  const before = core.regionChainStats().chained;
  for (const fe of [0, ...modes]) {
    compare(input(fe, ee), program.length, dispatch, 1000, start);
    compare(input(fe, ee | se), 2, dispatch, 1000, start);
    compare(input(fe, ee), 2, dispatch, 2, start);
  }
  compare(input(0, 0, {pending:external}), 2, dispatch, 1000, start);
  assert.equal(core.regionChainStats().chained, before + 4);

  // Two bl calls across three modules. Only a guest return (3) to the
  // expected LR can resume each caller. The continuations add to r3 and
  // store it to scratch. A guard exit (0) or helper halt (2) must pass
  // through both callers without executing either continuation.
  const outer = start + 0x10000;
  const middle = outer + 0x100, leaf = middle + 0x100;
  const mflr6 = 0x7cc802a6, mtlr6 = 0x7cc803a6;
  install(compile([0x48000101, suffix[0], 0x480003f8], outer, core, true)); // bl middle; stw; b out
  install(compile([mflr6, 0x480000fd, addi, mtlr6, blr], middle, core, true)); // bl leaf
  install(compile([addi, mtmsr5, blr], leaf, core, true));
  const m = core.module;
  for (const [words, steps, end, stops] of [
    [input(0x900, ee), 11, outer + 0x400, 0],
    [input(0, 0, {pending:external}), 5, leaf + 8, 0],
    [input(0x900, se), 5, leaf + 8, 0],
    [input(0, ee, {pending:external}), 5, 0x500, 1],
    [input(0, 0x800, {fpscr:fex}), 5, 0x700, 1]
  ]) {
    core.regionStats(0);
    m._DolphinWeb_RegionCallStats(1);
    try {
      compare(words, steps, dispatch, 1000, outer);
      assert.equal(core.pc(), end);
      const ptr = m._DolphinWeb_RegionCallStats(-1) >>> 0;
      const calls = new Uint32Array(m.HEAPU8.buffer, ptr, 6);
      assert.equal(calls[0], 2);
      assert.equal(calls[5], 2); // peak depth
      assert.equal(core.regionStats().regionStops, stops);
    } finally {
      m._DolphinWeb_RegionCallStats(0);
    }
  }
}
