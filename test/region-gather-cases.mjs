// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export function checkGather({baseline, core, state, compile, compare, pc}) {
  const m = core.module;
  assert.equal(baseline.module._DolphinGuestGatherReset, undefined);
  const at = pc + 0x30000, scratch = 0x00100000, base = scratch + 64;
  const words = state(0, {values:[1.5]});
  words[4] = 0xcc008000; // r4, uncached gather pipe, GQR0 is float.
  new DataView(words.buffer).setFloat64((48 + 4 * 2 + 2) * 4, -2.25, true); // f2.ps1
  words.fill(0xa5a5a5a5, 176, 240);
  const lanes = [0x3f, 0xc0, 0, 0, 0xc0, 0x10, 0, 0]; // big-endian 1.5, -2.25
  for (const [name, op, width] of [
    ['stfs', 0xd0440000, 4], ['psq_st W=1', 0xf0448000, 4], ['psq_st W=0', 0xf0440000, 8]
  ]) {
    const body = compile([op, 0x4e800020], at); // store f2 to 0(r4), blr
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(body.bytes));
    assert.ok(imports.some(entry => entry.module === 'env' && entry.name === 'fastcheck_gpfifo'), name);
    for (const pending of [0, 23, 24, 27, 28, 29, 31]) for (const wrap of [0, 1]) {
      const start = base + wrap * 32;
      const data = Uint8Array.from({length:pending + width}, (_, i) =>
        i < pending ? i + 1 : lanes[i - pending]);
      const burst = data.length >= 32;
      const memory = new Uint8Array(256).fill(0xa5);
      if (burst) memory.set(data.subarray(0, 32), start - scratch);
      const spill = data.subarray(burst ? 32 : 0);
      let pipe;
      const prepare = () => {
        pipe = m._DolphinGuestGatherReset(pending, wrap) >>> 0;
        assert.ok(pipe);
      };
      // Check both implementations independently so two missed writes cannot agree.
      const inspect = engine => {
        const label = engine + ' ' + name + ' pending=' + pending + ' wrap=' + wrap;
        const count = m._DolphinGuestGatherCount();
        assert.equal(count, spill.length, label);
        assert.equal(m._DolphinGuestGatherPointer(), burst ? base + (1 - wrap) * 32 : start, label);
        assert.deepEqual(m.HEAPU8.slice(pipe, pipe + count), spill, label);
        assert.deepEqual(core.ram().slice(scratch, scratch + memory.length), memory, label);
      };
      compare(words, 2, () => assert.equal(core.runRegion(body.handle), 0), 1000, at, prepare, inspect);
    }
  }

  // A flush at block exit would pass all final-state checks above. Read the
  // last word of the burst immediately after stfs, before the branch.
  const ordered = compile([0xd0440004, 0x8061005c, 0x4e800020], at); // stfs f2,4(r4), lwz r3,92(r1), blr
  compare(words, 3, () => assert.equal(core.runRegion(ordered.handle), 0), 1000, at,
    () => assert.ok(m._DolphinGuestGatherReset(28, 0)),
    engine => assert.equal(core.state()[3], 0x3fc00000, engine + ' read after stfs'));
}
