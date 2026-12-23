// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

// SingleStepInner performs the memory operation. The oracle takes a pending
// synchronous fault at that instruction before comparing the two snapshots.
export function checkAlignment({core, state, compile, compare, pc}) {
  const at = pc + 0x40000;
  const addi = 0x38630001, blr = 0x4e800020;
  // Use f2 and r4 for both forms. At offset 20 even a double is only
  // four-byte aligned, which is a legal access on this CPU.
  for (const [name, d, x] of [
    ['lfs', 48, 535], ['lfd', 50, 599], ['stfs', 52, 663], ['stfd', 54, 727]
  ]) {
    for (const update of [false, true]) for (const indexed of [false, true]) {
      const opcode = indexed ? (31 << 26) | (5 << 11) | ((x + (update ? 32 : 0)) << 1)
        : ((d + Number(update)) << 26) | 20;
      const instruction = (opcode | (2 << 21) | (4 << 16)) >>> 0;
      // A committed prefix distinguishes the faulting PC from the entry.
      // The second addi must never run after an alignment exception.
      const body = compile([addi, instruction, addi, blr], at);
      for (const low of [0, 1, 2, 3]) {
        const words = state(0);
        words[4] = 0x80100000 + low;
        words[5] = 20;
        words.fill(0xa5a5a5a5, 176, 240);
        const label = name + (update ? 'u' : '') + (indexed ? 'x' : '') + ' low=' + low;
        const address = words[4] + 20;
        const inspect = engine => {
          const result = core.state();
          const context = engine + ' ' + label;
          assert.equal(result[3], low ? 1 : 2, context);
          assert.equal(result[4], !low && update ? address : words[4], context);
          if (!low) return;
          assert.equal(result[47], 0x600, context); // Alignment vector.
          assert.equal(result[240], at + 4, context); // SRR0.
          assert.equal(result[242], address, context); // DAR.
          assert.deepEqual(result.subarray(48, 240), words.subarray(48, 240), context);
        };
        compare(words, low ? 2 : 4, () => assert.equal(core.runRegion(body.handle), low ? 3 : 0, label),
          1000, at, undefined, inspect);
      }
    }
  }
}
