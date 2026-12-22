// SPDX-License-Identifier: GPL-2.0-or-later
// Append the release emitter's prefix before a synthetic inner dispatch.
// A private local function and a stub exercise both kinds of tail transfer.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const path = '../target/wasm32-unknown-unknown/release/examples/dispatch_exit.wasm';
const module = new WebAssembly.Module(readFileSync(new URL(path,import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module),[]);
const {memory,output_ptr,emit} = new WebAssembly.Instance(module).exports;
const size = n => n < 128 ? [n] : [128 | (n & 127),...size(n >>> 7)];
const section = (id,bytes) => [id,...size(bytes.length),...bytes];
const heap = new WebAssembly.Memory({initial:2,maximum:2,shared:true});
const words = new Uint32Array(heap.buffer);
const state = 4096, record = 256;
const counters = new BigUint64Array(heap.buffer,record,6);
const last = 24576*65536-48;

for (const args of [[3,0,0,0,1],[0,0,0,0,0],[0,0,8,0,1],[0,0,8,1,0],[1,0,last+8,0,1],
  [1,0,12,0,1],[2,0,8,0,1],[2,0,0,0,0],[2,65536,0,0,1],[2,2,0,0,1],[2,0,0,0,65536]])
  assert.equal(emit(...args),0);
assert.ok(emit(0,65532,last,0,0) > 0);

function runExit(mode, offset, predicted = 0, target = 0) {
  const n = emit(mode,offset,mode === 2 ? 0 : record,predicted,target);
  assert.ok(n > 0 && n < (mode === 2 ? 25 : 150));
  const prefix = new Uint8Array(memory.buffer,output_ptr(),n);
  const local = [0,0x20,0,0x41,7,0x73,0x0b]; // return state ^ 7
  const entry = [1,2,127,...prefix,0x20,0,0x12,0,0x0b];
  const program = new WebAssembly.Module(Uint8Array.from([
    0,97,115,109,1,0,0,0,
    ...section(1,[1,96,1,127,1,127]),
    ...section(2,[3, 0,1,109,2,3,2,2, 0,1,100,0,0, 0,1,115,0,0]),
    ...section(3,[2,0,0]), ...section(7,[1,1,102,0,3]),
    ...section(10,[2,...size(local.length),...local,...size(entry.length),...entry]),
  ]));
  const calls = [];
  function helper(name, result) {
    return ptr => {
      assert.equal(ptr,state);
      calls.push(name);
      // The record must already be complete when the chosen helper runs.
      if (mode !== 2) assert.equal(counters[0],counters[2]+counters[4]+counters[5]);
      return result;
    };
  }
  const imports = {m:heap,d:helper('dispatch',11),s:helper('stub',12)};
  const {f} = new WebAssembly.Instance(program,{'':imports}).exports;
  return (pc,expected) => {
    const word = (state+offset)/4;
    const hit = mode !== 0 && pc === predicted;
    words[word] = pc;
    calls.length = 0;
    assert.equal(f(state),hit ? target === 1 ? 12 : state ^ 7 : 11);
    assert.deepEqual(calls,hit ? target === 1 ? ['stub'] : [] : ['dispatch']);
    assert.equal(words[word],pc);
    assert.deepEqual([...counters],expected.map(BigInt));
  };
}

// Use zero in both positions, repeated PCs, low-bit differences, and a
// third distinct destination that never replaces either learned value.
for (const [first,second] of [[0,0xffffffff],[0x80000001,0]]) {
  counters.fill(0n);
  const train = runExit(0,188);
  train(first,[1,first,1,0,0,0]);
  train(first,[2,first,2,0,0,0]);
  train(second,[3,first,2,second,1,0]);
  train(0x80000000,[4,first,2,second,1,1]);
  train(second,[5,first,2,second,2,1]);
  train(first,[6,first,3,second,2,1]);
  // A zero low word of the count must not mark the slot as empty.
  counters[0] = 2n ** 32n + 3n;
  counters[2] = 2n ** 32n;
  train(second,[2**32+4,first,2**32,second,3,1]);
}

for (const [offset,pc,target] of [[0,0,2],[188,0xffffffff,1],[65532,0x80000000,2]]) {
  for (const mode of [1,2]) {
    counters.fill(mode === 2 ? 0xffn : 0n);
    const probe = runExit(mode,offset,pc,target);
    const expected = (hits,misses) => mode === 2 ? Array(6).fill(255) :
      [hits+misses,0,hits,0,0,misses];
    probe((pc ^ 1) >>> 0,expected(0,1));
    probe(pc,expected(1,1));
    probe((pc ^ 0x80000000) >>> 0,expected(1,2));
    probe(pc,expected(2,2));
  }
}
console.log('Checked synthetic exit training, exact PC matching and both tail destinations');
