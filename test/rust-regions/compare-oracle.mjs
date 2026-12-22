// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';

// The register and immediate forms use different fields for signedness.
function compare({field, signed, register, immediate}) {
  const base = field << 23; // RA = 0 reads the current value of r0.
  if (register) return (31 << 26) | base | (31 << 11) | (signed ? 0 : 32 << 1);
  return ((signed ? 11 : 10) << 26) | base | (immediate & 0xffff);
}

export async function checkComparisons({pc, asm, state, final, prepare, run, translate, cppRegion, core, census}) {
  const taken = pc - 128;
  const saved = state.slice();
  for (const register of [false, true]) for (const signed of [false, true]) {
    for (let bit = 0; bit < 32; ++bit) {
      const field = bit >>> 2;
      const bo = (field + Number(register) + Number(signed)) % 2 ? 4 : 12;
      const immediate = signed ? -32768 : 65535;
      const cmp = compare({field, signed, register, immediate});
      const prefix = field & 1 ? [asm.addi(0, 3, 1)] : [];
      const length = prefix.length + 2, next = pc + 4 * length;
      const handles = await prepare([...prefix, cmp, asm.bc(bo, bit, next - 4, taken),
        asm.addi(5, 5, 1), asm.b(next + 4, final)], [pc]);
      for (const [a, b] of [[0, 0], [0x80000000, 0x7fffffff], [0x7fffffff, 0x80000000],
        [0xffffffff, 1], [immediate, immediate]]) {
        state[0] = prefix.length ? ~a : a;
        state[3] = a - 1;
        state[31] = b;
        const left = signed ? a | 0 : a >>> 0;
        const right = register ? (signed ? b | 0 : b >>> 0) : immediate;
        const set = [left < right, left > right, left === right, false][bit % 4];
        const branch = set === (bo === 12);
        // Initialize every bit opposite the tested value to expose stale reads.
        const cr = set ? 0 : 0xffffffff;
        run(handles, pc, length, 1, cr, branch ? taken : next);
        run(handles, pc, branch ? length : length + 2, length + 3, cr, branch ? taken : final);
      }
      run(handles, pc, 0, length, 0, pc, true);
    }
  }
  state.set(saved);

  // r31 initially holds -1. Compare with its newly computed value +1.
  // A second block must consume CR7 from memory on the equal path.
  const next = pc + 12, equal = pc - 256;
  const dependent = await prepare([asm.addi(31, 3, 1),
    compare({field:7, signed:true, register:true}), asm.bc(12, 28, pc + 8, taken),
    asm.addi(7, 7, 1), asm.bc(12, 30, next + 4, equal),
    asm.addi(5, 5, 1), asm.b(next + 12, final)], [pc, next]);
  state[3] = 0;
  state[31] = 0xffffffff;
  state[0] = 0xffffffff;
  run(dependent, pc, 3, 8, 0, taken);
  state[0] = 1;
  run(dependent, pc, 5, 8, 0, equal);
  run(dependent, pc, 3, 2, 0, next);
  state[0] = 2;
  run(dependent, pc, 7, 8, 2, final);
  run(dependent, next, 2, 8, 2, equal);
  state.set(saved);

  // Read a different field after writing CR7, then execute an internal
  // unconditional jump that publishes CR0 before entering an opaque block.
  const mid = pc + 8, end = mid + 8;
  const words = [asm.cmplwi(3, 1, 7), asm.beq(pc + 4, end),
    asm.cmplwi(4, 2), asm.b(mid + 4, end), asm.addi(5, 5, 1), asm.b(end + 4, final)];
  const handles = await prepare(words, [pc, mid]);
  function exercise(pair) {
    run(pair, pc, 6, 7, 0, final);
    run(pair, pc, 4, 7, 0x20000000, final);
    run(pair, mid, 2, 1, 0, end);
  }
  exercise(handles);
  // Check the original counter modes against both paths and a cold entry.
  const {fragment} = await translate(words);
  let counterCases = 0;
  for (const pass of ['expressions', 'compares']) {
    const probe = createCensus(core.module, census, instrumentFragment, pass);
    try {
      const before = probe.snapshot();
      exercise([cppRegion(fragment), cppRegion(probe.instrument(fragment))]);
      counterCases += 3;
      const counts = difference(before, probe.snapshot(), pass);
      assert.deepEqual(counts, {activations:3, fp:0, opaque:2, otherStatic:pass === 'expressions' ? 4 : 0,
        jump:0, conditional:0, longJump:0, longConditional:0,
        ...(pass === 'compares' && {compareConditional:2, compareJump:2})});
    } finally {
      probe.release();
    }
  }
  // The first two bodies shrink. Check that probes still land at both
  // new starts and on the untouched C++ successor after both edits.
  const selected = createCensus(core.module, census, instrumentFragment, 'selection');
  try {
    const marked = await prepare(words, [pc, mid], selected);
    const before = selected.snapshot();
    exercise(marked);
    counterCases += 3;
    const counts = difference(before, selected.snapshot(), 'selection');
    assert.deepEqual(counts, {...before, activations:3, emitted:4, other:2});
    assert.equal(selected.report().sites.emitted, 2);
  } finally {
    selected.release();
  }
  return counterCases;
}
