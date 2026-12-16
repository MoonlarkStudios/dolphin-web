// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export function* frameCases(randomState, makeRng, fused) {
  const rng = makeRng(284);
  const blr = 0x4e800020, frsp = 0xfca00818, psAdd = 0x1081102a, fmadds = 0xec8110fa;
  const dense = Array.from({length:32}, (_, i) => 0x38000001 | i << 21 | i << 16);
  // Check the declaration order, including scalar scratch split by SIMD.
  const gpr = n => Array(n).fill(0x7f), fp = n => Array(n).fill(0x7c), simd = n => Array(n).fill(0x7b);
  const psMadd = 0x108110fa;
  for (const [name, ops, frame] of [
    ['reuse r3 r31', [0x3be30001, 0x387ffffe, 0x3bff0001], gpr(2)],
    ['all GPRs', dense, gpr(32)],
    ['vector first', [psAdd, frsp, psAdd], [...simd(3), ...fp(2)]],
    ['scalar vector scalar', [0x3bff0001, frsp, psAdd, fmadds], [...gpr(1), ...fp(2), ...simd(3), ...fp(13)]],
    ['paired multiply-add', [0x3bff0001, fmadds, psMadd, psAdd], [...gpr(1), ...fp(15), ...simd(fused ? 4 : 3)]]
  ]) {
    const state = randomState(rng);
    state[36] = 0;
    state[37] = 0x2032;
    yield {name:'frame ' + name, program:[...ops, blr], state, frame};
  }
}

// Inspect one generated function. Share the local declaration parser
// between the frame and entry-load probes.
function inspect(bytes) {
  let pos = 8;
  function uleb() {
    let n = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const byte = bytes.readUInt8(pos++);
      n += (byte & 127) * 2 ** shift;
      if (byte < 128) return n;
    }
    assert.fail('Invalid unsigned LEB');
  }
  while (pos < bytes.length) {
    const id = bytes.readUInt8(pos++);
    const size = uleb();
    if (id !== 10) {
      pos += size;
      continue;
    }
    assert.equal(uleb(), 1, 'Expected one function');
    const length = uleb(), end = pos + length;
    assert.ok(end <= bytes.length);
    const types = [];
    for (let groups = uleb(); groups; --groups) {
      const count = uleb(), type = bytes.readUInt8(pos++);
      assert.ok(count + types.length <= 62, 'Too many locals in generated block');
      types.push(...Array(count).fill(type));
    }
    const loads = [], load = Buffer.from([0x20, 0, 0x28, 2]); // local.get 0 / i32.load
    while (bytes.subarray(pos, pos + load.length).equals(load)) {
      pos += load.length;
      uleb(); // guest state offset
      if (bytes[pos++] !== 0x21) break;
      const local = uleb();
      if (local < 8 || local >= 40) break;
      loads.push(local - 8);
    }
    assert.ok(pos <= end);
    return {types, loads};
  }
  assert.fail('Missing WASM code section');
}

export const entryLoads = bytes => inspect(bytes).loads;

export function checkFrame(bytes, frame, compact, label) {
  const {types} = inspect(bytes);
  const repeat = (n, type) => Array(n).fill(type);
  assert.deepEqual(types.slice(0, 7), [0x7f, 0x7f, 0x7f, 0x7e, 0x7e, 0x7c, 0x7f], label);
  assert.deepEqual(types.slice(7), compact ? frame : [...repeat(32, 0x7f), ...repeat(16, 0x7c),
    ...repeat(3, 0x7f), ...repeat(4, 0x7b)], label);
}
