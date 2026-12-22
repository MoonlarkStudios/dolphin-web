// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {loadCompiler} from './backend.mjs';

const entry = 0x8000_1000, second = entry + 8, ram = 0x8010_0000;
const cr = 32, msr = 37, pending = 46, pc = 47, npc = 248, budget = 249;
const loads = 250, stores = 251, base = 252, length = 253, payload = 1024;
const firstWord = 0x89ab_cdef, nextWord = 0x1234_5678, lastWord = 0xfedc_ba98;

// Expected results are literal fixture values. No copy of the emitter's
// bounds calculation decides whether an address should succeed.
const programs = [
  // addi r3,r1,4 then lwz r3,-4(r3). Failure must still publish A's r3.
  [[3, 1, 4], [3, 3, -4], [
    {status:3, ticks:3},
    {status:4, direct:true},
    {status:3, direct:true, r3:ram + 8, value:nextWord, ticks:1},
    {status:4, r1:ram - 4},
    {status:4, r1:ram + 1},
    {status:4, r1:ram + 8},
    {status:3, size:7},
    {status:4, size:7, r1:ram + 4},
    {status:3, size:64512, r1:ram + 64508, value:lastWord},
    {status:4, size:64512, r1:ram + 64512},
    {status:4, size:64513},
    {status:4, size:0xffff_ffff},
    {status:4, size:3},
    {status:4, size:0},
    {status:4, window:ram + 1, r1:ram + 4},
    {status:3, window:0x8000_0000, r1:0x8000_0000, size:4},
    {status:4, window:0x7fff_fffc, r1:0x8000_0000},
    {status:3, window:0x817f_fffc, r1:0x817f_fffc, size:4},
    {status:4, window:0x817f_fffc, r1:0x817f_fffc, size:5},
    {status:4, window:0xffff_fffc, r1:0xffff_fffc},
    {status:4, r1:0xc010_0000},
    {status:4, r1:0xcc00_0000},
    {status:1, size:0, ticks:1},
    {status:2, size:0, ticks:2},
    {status:0, mode:0x31},
    {status:0, direct:true, ticks:0},
    {status:0, exceptions:1},
    {status:3, value:0x0302_0100, replace:true}
  ]],
  // Forward without overwriting. Exercise the most negative displacement.
  [[3, 1, 1], [0, 3, -32768], [
    {status:3, r1:ram + 32767}, {status:4, r1:ram + 32766}
  ]],
  // Overwrite without forwarding. A short slice never reads B's base.
  [[3, 1, 4], [3, 2, 32767], [
    {status:3}, {status:4, size:3}, {status:2, ticks:1}
  ]],
  // RA=0 is a literal even when r0 contains a valid address after A.
  [[0, 1, 4], [0, 0, -4], [{status:4}, {status:4, direct:true}]],
  // Literal -1 wraps to zero in B's effective address.
  [[31, 0, -1], [4, 31, 1], [{status:4}]]
];

function check(instance, [dest, source, add], [target, address], trace, optimized, trial) {
  const {status, direct = false, ticks = 9, mode = 0x2032, exceptions = 0,
    window = ram, size = 8, r1 = ram, r3 = 0xdead_beef, value = firstWord} = trial;
  const state = new Uint32Array(instance.memory.buffer);
  state.fill(0xa5a5_5a5a);
  state.set([ram + 4, r1, ram - 32767, r3]);
  state[cr] = status === 1 || direct ? 0x8000_0000 : 0;
  state[msr] = mode;
  state[pending] = exceptions;
  state[pc] = direct ? second : entry;
  state[budget] = ticks;
  state[loads] = state[stores] = 0;
  state[base] = window;
  state[length] = size;
  const data = new DataView(state.buffer, payload);
  data.setUint32(0, trial.replace ? value : firstWord);
  data.setUint32(4, nextWord);
  data.setUint32(data.byteLength - 4, lastWord);

  const expected = state.slice();
  if (status !== 0 && !direct) {
    expected[dest] = (source ? expected[source] : 0) + add;
    expected[budget] -= 2;
    expected[pc] = expected[npc] = status === 1 ? entry + 32 : second;
    if (trace && source) ++expected[loads];
    if (trace && !(optimized && status === 3 && dest === target)) ++expected[stores];
  }
  if (status === 3 || status === 4) {
    const forwarded = optimized && !direct && dest === address;
    if (trace && address && !forwarded) ++expected[loads];
  }
  if (status === 3) {
    expected[target] = value;
    expected[budget] -= 2;
    expected[pc] = expected[npc] = entry - 4;
    if (trace) ++expected[stores];
  }
  const label = JSON.stringify({dest, target, address, trace, optimized, trial});
  assert.equal(instance.run(), status, label);
  assert.deepEqual(state, expected, label);
}

function loadIntoBase(compile, optimized) {
  // addi r3,r3,4 / beq / lwz r3,0(r3) / b
  const bytes = compile(entry, [0x3863_0004, 0x4180_001c, 0x8063_0000, 0x4bff_fff0], optimized);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
}

// Reuse the exact instance and state returned on a miss. A advances r3
// and B needs that same r3 as both its base and its destination.
function retryLoad(compile, trace, optimized) {
  const {memory, run} = loadIntoBase(compile, optimized);
  const state = new Uint32Array(memory.buffer);
  state[3] = ram - 4;
  state[msr] = 0x2032;
  state[pc] = entry;
  state[budget] = 5;
  state[base] = ram;
  assert.equal(run(), 4);
  assert.equal(state[3], ram);
  assert.equal(state[pc], second);
  assert.equal(state[budget], 3);
  state[length] = 4;
  new DataView(memory.buffer).setUint32(payload, firstWord);
  const expected = state.slice();
  expected[3] = firstWord;
  expected[pc] = expected[npc] = entry - 4;
  expected[budget] = 1;
  expected[loads] = trace ? (optimized ? 2 : 3) : 0;
  expected[stores] = trace ? 2 : 0;
  assert.equal(run(), 3);
  assert.deepEqual(state, expected, 'Retry must read the published register and charge only B');
  assert.equal(run(), 0);
  assert.deepEqual(state, expected, 'The external exit is not another entry');
}

// Exercise every byte offset, then vary both ends of the mapping. Use
// exact JS sums as an independent reference for the Wasm unsigned checks.
function checkWindow(compile) {
  const {memory, run} = loadIntoBase(compile, true);
  const state = new Uint32Array(memory.buffer);
  const data = new DataView(memory.buffer, payload);
  const capacity = data.byteLength;
  for (let offset = 0; offset < capacity; offset += 4) {
    data.setUint32(offset, Math.imul(0x9e37_79b9, offset + 1));
  }
  const original = new Uint8Array(memory.buffer, payload).slice();
  state[msr] = 0x2032;
  function attempt(start, size, address) {
    state[3] = address;
    state[pc] = second;
    state[budget] = 2;
    state[base] = start;
    state[length] = size;
    const valid = start >= 0x8000_0000 && start + size <= 0x8180_0000 && size <= capacity &&
      start % 4 === 0 && address % 4 === 0 && address >= start && address + 4 <= start + size;
    const expected = valid ? data.getUint32(address - start) : address;
    assert.equal(run(), valid ? 3 : 4, `start=${start} size=${size} address=${address}`);
    assert.equal(state[3], expected);
    assert.equal(state[budget], valid ? 0 : 2);
    assert.equal(state[pc], valid ? entry - 4 : second);
  }
  for (let offset = 0; offset < capacity; ++offset) attempt(ram, capacity, ram + offset);
  for (const start of [0, 0x7fff_fffc, 0x8000_0000, ram + 1, 0x817f_fffc, 0x8180_0000, 0xffff_fffc]) {
    for (const size of [0, 1, 3, 4, 5, capacity, capacity + 1, 0x8000_0000, 0xffff_ffff]) {
      for (const offset of [-4, 0, 1, 4, size - 4, size - 1, size]) {
        attempt(start, size, (start + offset) >>> 0);
      }
    }
  }
  assert.deepEqual(new Uint8Array(memory.buffer, payload), original);
}

const operands = ([d, a, n]) => (d << 21) | (a << 16) | (n & 0xffff);
let count = 0;
for (const trace of [false, true]) {
  const compile = await loadCompiler({trace});
  if (!trace) checkWindow(compile);
  for (const optimized of [false, true]) {
    retryLoad(compile, trace, optimized);
    for (const [first, load, trials] of programs) {
      const words = [0x3800_0000 + operands(first), 0x4180_001c,
        0x8000_0000 + operands(load), 0x4bff_fff0];
      const bytes = compile(entry, words, optimized);
      assert.ok(bytes instanceof Uint8Array);
      words[2] += 0x0400_0000; // lwzu updates the base and must be refused.
      assert.equal(compile(entry, words, optimized), null);
      const module = new WebAssembly.Module(bytes);
      assert.deepEqual(WebAssembly.Module.imports(module), []);
      const instance = new WebAssembly.Instance(module).exports;
      assert.equal(instance.memory.buffer.byteLength, 65536);
      for (const trial of trials) {
        check(instance, first, load, trace, optimized, trial);
        ++count;
      }
    }
  }
}
assert.equal(count, 144);
console.log(count, 'guarded lwz executions and 4 retries matched state, memory and register access counts');
console.log('Full 64,512-byte window and malformed ranges matched independent bounds checks');
