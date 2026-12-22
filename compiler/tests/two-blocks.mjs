// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {loadCompiler} from './backend.mjs';

const entry = 0x8000_1000, second = entry + 8;
const cr = 32, msr = 37, pending = 46, pc = 47, npc = 248, budget = 249;
const loads = 250, stores = 251;

// Each tuple is [destination, source, signed immediate]. Both branches are
// relative to the instruction itself. Test the high and low bits of CR.
const addi = ([d, a, n]) => 0x3800_0000 | (d << 21) | (a << 16) | (n & 0xffff);
const programs = [
  [[3, 1, 1], [4, 3, -1]],           // forward only, unsigned wrap
  [[3, 1, -32768], [3, 2, 32767]],  // overwritten without forwarding
  [[1, 1, 1], [1, 1, -32768]],      // forward and overwrite
  [[0, 2, 32767], [31, 0, -1]],     // r0 is writable, RA=0 is a literal
  [[31, 0, -1], [2, 31, 1]],        // forward a constant
  [[1, 2, 1], [2, 2, -1]]           // unrelated writes
];
const trials = [
  {status:3, ticks:4}, {status:3, start:second, ticks:1},
  {status:1, ticks:1}, {status:2, ticks:2}, {status:2, ticks:1},
  {status:0, start:entry + 4}, {status:0, start:entry + 16},
  {status:0, ticks:0}, {status:0, ticks:-1}, {status:0, exceptions:1},
  {status:0, mode:0x20}, {status:0, mode:0x10}, {status:0, mode:0x31},
  {status:3, ticks:3, mode:0x8030}, {status:3, start:second, ticks:2}
];

function check(instance, [first, last], trace, optimized, branchOnSet, trial) {
  const {status, start = entry, ticks = 9, exceptions = 0, mode = 0x30} = trial;
  const state = new Uint32Array(instance.memory.buffer);
  state.fill(0xa5a5_5a5a);
  for (let i = 0; i < 32; ++i) state[i] = 0x1111_0000 + i;
  state[1] = 0xffff_ffff;
  state[2] = 0x7fff_ffff;
  // Direct entry at B must ignore a condition that would skip it from A.
  const take = status === 1 || start === second;
  const bit = branchOnSet ? 0x8000_0000 : 1;
  state[cr] = take === branchOnSet ? bit : 0;
  state[msr] = mode;
  state[pending] = exceptions;
  state[pc] = start;
  state[budget] = ticks;
  state[loads] = state[stores] = 0;

  // Interpret the source tuples independently of decoding and optimization.
  // Typed array assignment performs the 32-bit wrap. Refusals leave even NPC
  // and the trace counters untouched.
  const expected = state.slice();
  const both = status === 3 && start === entry;
  function add([destination, source, immediate]) {
    expected[destination] = (source === 0 ? 0 : expected[source]) + immediate;
    expected[budget] -= 2;
    if (trace && source) ++expected[loads];
    if (trace) ++expected[stores];
  }
  if (status) {
    if (start === entry) add(first);
    if (status === 3) add(last);
    expected[pc] = expected[npc] = status === 1 ? entry + 32 : status === 2 ? second : entry - 4;
    if (trace && optimized && both) {
      if (last[1] !== 0 && first[0] === last[1]) --expected[loads];
      if (first[0] === last[0]) --expected[stores];
    }
  }
  const label = JSON.stringify({first, last, trace, optimized, trial});
  assert.equal(instance.run(), status, label);
  assert.deepEqual(state, expected, label);
}

let count = 0;
for (const trace of [false, true]) {
  const compile = await loadCompiler({trace});
  for (const optimized of [false, true]) {
    for (const [i, program] of programs.entries()) {
      const branchOnSet = i % 2 === 0;
      const words = [addi(program[0]), branchOnSet ? 0x4180_001c : 0x409f_001c,
        addi(program[1]), 0x4bff_fff0];
      const bytes = compile(entry, words, optimized);
      assert.ok(bytes instanceof Uint8Array);
      // A refused job immediately after success must never publish stale code.
      const bad = words.slice();
      bad[i % 4] = 0;
      assert.equal(compile(entry, bad, optimized), null);
      const module = new WebAssembly.Module(bytes);
      assert.deepEqual(WebAssembly.Module.imports(module), []);
      const instance = new WebAssembly.Instance(module).exports;
      assert.equal(instance.memory.buffer.byteLength, 65536);
      for (const trial of trials) {
        check(instance, program, trace, optimized, branchOnSet, trial);
        ++count;
      }
    }
  }
}
console.log(count, 'two-block Wasm executions matched state and register access counts');
