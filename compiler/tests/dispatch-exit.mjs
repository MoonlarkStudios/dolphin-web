// SPDX-License-Identifier: GPL-2.0-or-later
// Append the emitter's prefix before a synthetic inner dispatch.
// A private local function and a stub exercise both kinds of tail transfer.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

function loadEmitter(dir) {
  const path = '../target/'+dir+'wasm32-unknown-unknown/release/examples/dispatch_exit.wasm';
  const module = new WebAssembly.Module(readFileSync(new URL(path,import.meta.url)));
  assert.deepEqual(WebAssembly.Module.imports(module),[]);
  return new WebAssembly.Instance(module).exports;
}
const ordinary = loadEmitter('');
assert.equal(ordinary.emit_pair,undefined);
const {memory,output_ptr,emit:research,emit_pair:emitPair} = loadEmitter('research/');
function emit(...args) {
  const n = ordinary.emit(...args);
  assert.equal(research(...args),n);
  assert.deepEqual(new Uint8Array(memory.buffer,output_ptr(),n),
    new Uint8Array(ordinary.memory.buffer,ordinary.output_ptr(),n));
  return n;
}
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

// One load and two exact comparisons. Timing emits no counter setup,
// reads or updates. The existing single-target form needs no PC local.
const output = length => [...new Uint8Array(memory.buffer,output_ptr(),length)];
const load = [0x20,0,0x28,2,4];
const first = [0x41,0,0x46,4,0x40,0x20,0,0x12,1,0x0b];
const second = [0x41,0x7f,0x46,4,0x40,0x20,0,0x12,2,0x0b];
assert.deepEqual(output(emit(2,4,0,0,1)),[...load,...first]);
assert.deepEqual(output(emitPair(2,4,0,0,1,0xffffffff,2)),
  [...load,0x22,2,...first,0x20,2,...second]);
const maxPair = emitPair(1,65532,last,0x80000000,65535,0x80000001,65535);
assert.equal(maxPair,87);
const saved = output(maxPair);
for (const args of [
  [0,0,8,0,0,1,1],[0,0,8,0,1,1,2],[3,0,0,0,1,1,2],
  [1,0,0,0,1,1,2],[1,0,12,0,1,1,2],[1,0,last+8,0,1,1,2],[2,0,8,0,1,1,2],
  [1,2,8,0,1,1,2],[2,65536,0,0,1,1,2],[1,0,8,0,1,0,2],[2,0,0,0xffffffff,1,0xffffffff,1],
  [1,0,8,0,0,1,1],[2,0,0,0,65536,1,1],[1,0,8,0,1,1,0],[2,0,0,0,1,1,65536]
]) {
  assert.equal(emitPair(...args),0);
  assert.deepEqual(output(maxPair),saved);
}

function runExit(mode, offset, predicted = 0, target = 0, secondPc, secondTarget) {
  const args = [mode,offset,mode === 2 ? 0 : record,predicted,target];
  const pair = secondPc !== undefined;
  const n = pair ? emitPair(...args,secondPc,secondTarget) : emit(...args);
  assert.ok(n > 0 && n <= (pair ? mode === 2 ? 43 : 87 : mode === 2 ? 24 : 149));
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
    const hit = mode === 0 ? 0 : pc === predicted ? target : pc === secondPc ? secondTarget : 0;
    words[word] = pc;
    calls.length = 0;
    assert.equal(f(state),[11,12,state ^ 7][hit]);
    assert.deepEqual(calls,[['dispatch'],['stub'],[]][hit]);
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

// Multiple entries can resolve to the same function or the same stub.
// Nonzero key sentinels prove verification never retrains either slot.
for (const [offset,a,x,b,y,miss] of [
  [0,0,1,0x80000000,2,1],
  [188,0xffffffff,2,0,1,0x7fffffff],
  [65532,0x80000000,2,0x80000001,2,0x80000002],
  [4,7,1,8,1,0x80000007]
]) {
  for (const mode of [1,2]) {
    const initial = [2**32,17,0,19,2**32,0];
    counters.set(initial.map(BigInt));
    const probe = runExit(mode,offset,a,x,b,y);
    const expected = (p,q,r) => mode === 2 ? initial :
      [2**32+p+q+r,17,p,19,2**32+q,r];
    probe(b,expected(0,1,0));
    probe(miss,expected(0,1,1));
    probe(a,expected(1,1,1));
    probe(b,expected(1,2,1));
    probe(a,expected(2,2,1));
    probe(miss,expected(2,2,2));
  }
}
console.log('Checked exit training, exact single and paired PC guards and both tail destinations');
