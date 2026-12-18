// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export function checkRfi({baseline, core, modes, pc, state, compile, compare, install,
  checkNested, makeRng, randomState}) {
  const rfi = 0x4c000064, addi = 0x38630001, stw = 0x90610010, blr = 0x4e800020;
  const ri = 2, dr = 0x10, ir = 0x20, fp = 0x2000, pr = 0x4000, ee = 0x8000;
  const ext = 4, dec = 1, dsi = 8, program = 0x80;
  const m = core.module;
  const at = pc + 0x1000, target = at + 0x80;
  assert.equal(baseline.module._DolphinGuestRfiSnapshot, undefined);
  function input(change = ri, mode = 0, pending = 0, next = target) {
    const words = state(mode, {pending});
    words[37] = 0x2030 | mode;
    words[240] = next;
    words[241] = words[37] ^ change;
    return words;
  }

  // Loading the 248-word image does not refresh the derived MSR state.
  // Run a real mtmsr before both halves so the reference cannot leave the
  // candidate's feature flags or memory mapping set to the expected result.
  const setup = at + 0x100;
  core.load(setup, Uint8Array.of(0x7c,0xa0,0x01,0x24, 0x7c,0x00,0x02,0x64)); // mtmsr r5, tlbie
  function prime() {
    const words = state(0);
    words[5] = words[37];
    core.loadState(words, setup);
    assert.equal(core.interpretOne(), 0);
    assert.equal(m._DolphinGuestRfiState(), 3); // IR and DR
    assert.equal(m._DolphinGuestPageTablePending(), 0);
  }
  function defer() {
    prime();
    const words = state(0);
    words[37] &= ~dr;
    core.loadState(words, setup + 4);
    assert.equal(core.interpretOne(), 0);
    assert.equal(m._DolphinGuestPageTablePending(), 1);
  }

  const empty = {completed:0, slow:0, trapped:0, interpreted:0};
  function snapshot(reset = false) {
    m._DolphinGuestRfiSnapshot(Number(reset));
    const result = globalThis.dolphinRfi;
    delete globalThis.dolphinRfi;
    return result;
  }
  assert.deepEqual(snapshot(true), empty);
  function expect(completed, slow = 0, trapped = 0) {
    assert.deepEqual(snapshot(), {completed, slow, trapped, interpreted:0});
    assert.deepEqual(snapshot(true), empty);
  }

  const control = compile([addi, rfi, stw, blr], at, baseline);
  assert.ok(!control.entries.includes(at + 4));
  baseline.loadState(input(), at);
  assert.equal(baseline.runRegion(control.handle), 0);
  assert.equal(baseline.pc(), at + 4);
  const body = compile([rfi, stw, blr], at);
  assert.deepEqual(body.entries, [at]);
  const hasMemoryBase = m._DolphinGuestRfiMemory() !== 0;
  function one(words, path, budget = 1000, prepare = prime) {
    const refused = path === 'refused', trapped = path === 'trap';
    const code = refused ? 4 : trapped ? 3 : 0;
    compare(words, refused ? 0 : 1, () => assert.equal(core.runRegion(body.handle), code),
      budget, at, prepare);
    expect(+(!refused && !trapped), +(path === 'slow' || trapped), +trapped);
    assert.equal(core.downcount(), budget - (refused ? 0 : 2));
    if (!trapped && !refused) {
      assert.equal(core.pc(), words[240]);
      assert.equal(core.state()[46], words[46]);
      assert.equal(m._DolphinGuestRfiState(), (core.state()[37] >>> 4) & 3);
      const expectedBase = core.state()[37] & dr ? 2 : 1;
      assert.equal(m._DolphinGuestRfiMemory(), hasMemoryBase ? expectedBase : 0);
    }
  }

  for (const fe of [0, ...modes]) {
    for (const mode of [fe, fe | ee]) {
      for (const budget of [1, 2, 3, 1000]) one(input(ri, mode), 'fast', budget);
      one(input(0, mode), 'slow');
      one(input(ri, mode | ri), 'slow'); // RI clears
      one(input(ri | ee, mode), 'slow');
      one(input(ri | pr, mode | pr), 'trap');
      assert.equal(core.pc(), 0x700);
      assert.equal(core.state()[240], at);
    }
  }
  // A successful restore may clear IR. Ignore interpretOne's IR-off
  // sentinel and compare the actual PC, NPC, mode and elapsed cycles.
  for (const change of [ee, fp, pr, dr, ir, dr | ir, ri | ir, 1, 0x100, 0x800, 0x900, 0x80000000])
    one(input(change), 'slow');
  one(input(ri, 0x40000), 'slow'); // MSR bit 18 is always cleared.
  const noFp = input();
  noFp[37] &= ~fp;
  noFp[241] &= ~fp;
  one(noFp, 'fast');
  for (const fe of modes) {
    const fex = input(ri | fe);
    fex[36] = 0x40000000; // rfi must not take mtmsr's immediate FP exception check.
    one(fex, 'slow');
  }
  one(input(ri | 0x78000000, 0x100000), 'fast'); // SRR1 bits outside the restore mask are ignored.
  for (let low = 1; low <= 3; ++low) one(input(ri, 0, 0, target | low), 'slow');
  one(input(ri), 'slow', 2, defer);
  assert.equal(m._DolphinGuestPageTablePending(), 0);
  one(input(dr), 'slow', 1, defer);
  assert.equal(m._DolphinGuestPageTablePending(), 1);
  prime();

  // Unlike mtmsr, restoring EE via rfi does not immediately take a masked interrupt.
  for (const pending of [ext, dec, ext | dec]) {
    one(input(ri, 0, pending), 'slow');
    one(input(ri | ee, 0, pending), 'slow');
    one(input(ri, ee, pending), 'slow');
    for (const fe of modes) one(input(ri, fe, pending), 'refused');
  }
  for (const pending of [dsi, program]) {
    one(input(ri, 0, pending), 'trap', 1);
    assert.equal(core.pc(), pending === dsi ? 0x300 : 0x700);
  }

  const rng = makeRng(0x5f101);
  for (let i = 0; i < 256; ++i) {
    const words = randomState(rng);
    words[33] &= 0x7fffffff;
    words[36] = 0;
    words[37] = 0x2030 | rng.pick([0, ee]) | rng.pick([0, ...modes]);
    if (i % 2 === 0) {
      words[240] &= ~3;
      words[241] = (words[37] | ri) ^ (rng.next() & ~0x87c0ffff);
    } else {
      words[241] &= ~fp; // Force an FP mode change.
    }
    one(words, i % 2 === 0 ? 'fast' : 'slow', 1 + rng.below(8));
  }

  // The prefix must commit independently and the restore must end the
  // dispatch even when SRR0 points at a mapped store in this fragment.
  const cut = at + 0x200;
  // rfi has no fallthrough. Make the store reachable from a separate
  // conditional branch, then enter at the addi on the other branch.
  const dirty = compile([0x4182000c, addi, rfi, stw, blr], cut - 4);
  for (const entry of [cut, cut + 4, cut + 8]) assert.ok(dirty.entries.includes(entry));
  for (const budget of [1, 2, 3, 4, 1000]) {
    const words = input(ri, 0, 0, cut + 8);
    compare(words, budget === 1 ? 1 : 2, () => assert.equal(core.runRegion(dirty.handle), 0),
      budget, cut, prime);
    expect(+(budget !== 1));
    assert.equal(core.pc(), budget === 1 ? cut + 4 : cut + 8);
  }
  for (const op of [rfi | 1, rfi | 0x800, rfi | 0x200000]) {
    const reserved = compile([addi, op, stw, blr], cut);
    assert.ok(!reserved.entries.includes(cut + 4));
    compare(input(), 1, () => assert.equal(core.runRegion(reserved.handle), 0), 1000, cut, prime);
    expect(0);
  }

  // The entry link is warm after the first dispatch. SRR0 is mapped by a
  // third module, but the store there may run only on a fresh dispatch.
  const start = pc + 0x10000, end = start + 8;
  install(compile([addi], start, core, true));
  install(compile([rfi], start + 4, core, true));
  install(compile([stw, blr], end, core, true));
  core.regionStats(0);
  const dispatch = () => assert.equal(core.dispatchRegion(), 1);
  for (const change of [ri, ri, ri | ee, dr, ir]) {
    const before = core.regionChainStats().chained;
    compare(input(change, 0, 0, end), 2, dispatch, 1000, start, prime);
    expect(1, +(change !== ri));
    assert.equal(core.regionChainStats().chained, before + 1);
    assert.equal(core.pc(), end);
    if (change & (ir | dr)) assert.equal(core.dispatchRegion(), 0);
  }
  compare(input(ri, 0, 0, end), 1, dispatch, 1, start, prime);
  expect(0);
  compare(input(ri, pr, 0, end), 2, dispatch, 1000, start, prime);
  expect(0, 1, 1);
  assert.equal(core.state()[240], start + 4);
  core.invalidate(start + 4, 4);
  core.load(start + 4, Uint8Array.of(0x38,0x63,0x00,0x01));
  compare(input(), 1, dispatch, 1000, start, prime);
  expect(0);

  // Even an exact LR match must unwind both callers. Resuming either
  // continuation would change r3, scratch memory and guest cycles.
  checkNested(start + 0x10000, [rfi, blr], leaf => {
    const resume = leaf - 0x100 + 8; // middle bl's continuation
    return [
      [input(ri, 0, 0, resume), 4, resume, 0],
      [input(ri | ee, 0, dec, resume), 4, resume, 0],
      [input(ri, pr, 0, resume), 4, 0x700, 1]
    ];
  }, prime);
  expect(2, 2, 1);
  console.log('RFI test CPU memory base:', hasMemoryBase ? 'verified' : 'unavailable');
}
