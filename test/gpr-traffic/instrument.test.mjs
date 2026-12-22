// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {instrument} from './instrument.mjs';
import {instrumentFragment} from './emit.js';

// Register accesses only, with a synthetic one-parameter Wasm wrapper.
// The compiler oracle checks the full translated control flow separately.
const words = [0x3bff0005, 0x4182000c, 0x389f0001, 0x48000008];
const load31 = [0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const store31 = [0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const load4 = [0x20, 0, 0x28, 2, 36, 0x21, 12];
const store4 = [0x20, 0, 0x20, 12, 0x36, 2, 36];
function fixture() {
  const body = [1, 39, 0x7f, ...load31, ...store31, 0x20, 0];
  const relocs = [{kind:'hint', offset:body.length}];
  body.push(0x04, 0x40, ...load4, ...load31, ...store4, 0x0b, 0x0b);
  return {entry:0, entries:[0,8], code:Uint8Array.from(body), relocs};
}

function runBody(code, memory) {
  const leb = n => n < 128 ? [n] : [n & 127 | 128, n >> 7];
  const body = [1, ...leb(code.length), ...code];
  const bytes = Uint8Array.from([
    0,97,115,109,1,0,0,0,
    1,5,1,0x60,1,0x7f,0, // (i32) -> ()
    2,8,1,1,109,1,109,2,0,1, // import memory m.m
    3,2,1,0, 7,5,1,1,102,0,0, // export f
    10,...leb(body.length),...body
  ]);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {m:{m:memory}}).exports.f;
}

function dispatchFixture(base, locals) {
  const code = Uint8Array.from([9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f,
    16, 0x7c, 3, 0x7f, 4, 0x7b, locals, 0x7f,
    2, 0x40, 0x20, 0, 0x0d, 0, 1, 0x0b, 0x0b]);
  return {code, relocs:[{offset:23}, {offset:25}], sites:[
    {offset:19, address:base}, {offset:23, address:base + 16384, edge:true},
    {offset:25, address:base + 128}
  ]};
}

test('a private local keeps dense counters small and preserves the original branch', () => {
  for (const locals of [2, 3]) {
    const counterBase = 1024;
    const input = dispatchFixture(counterBase, locals);
    const {code, relocs} = instrumentFragment(input, {counterBase});
    assert.deepEqual(input, dispatchFixture(counterBase, locals));
    assert.equal(code[17], locals + 1);
    assert.equal(code[relocs[0].offset], 0x0d);
    assert.equal(code[relocs[1].offset], 1);
    const memory = new WebAssembly.Memory({initial:1});
    const counters = new BigUint64Array(memory.buffer, counterBase);
    const run = runBody(code, memory);
    run(0);
    run(2);
    run(-1);
    assert.equal(counters[0], 3n);
    assert.equal(counters[2048], 2n);
    assert.equal(counters[16], 1n);
    const high = dispatchFixture(0x8000_0000, locals);
    const compact = instrumentFragment(high, {counterBase:0x8000_0000});
    assert.deepEqual([...compact.code.slice(19, 27)], [0x41, 128, 128, 128, 128, 120, 0x21, 63 + locals]);
    assert.ok(compact.code.length < instrumentFragment(high).code.length);
    runBody(compact.code, memory); // validate without accessing the high address
  }
});

test('relative counters require the pinned frame, entry and aligned in-range addresses', () => {
  for (const mutate of [
    f => { ++f.code[1]; }, f => { ++f.code[17]; }, f => { --f.code[18]; },
    f => { ++f.sites[0].offset; }, f => { f.sites[0].address += 8; },
    f => { f.sites[1].address = 1016; }, f => { ++f.sites[1].address; },
    f => { f.sites[1].address = 2 ** 32; }, f => { f.sites[2].offset = 23; }
  ]) {
    const input = dispatchFixture(1024, 3);
    mutate(input);
    assert.throws(() => instrumentFragment(input, {counterBase:1024}), /Invalid GPR/);
  }
});

test('counters follow executed sites and preserve branch hint offsets without moving the original', () => {
  const memory = new WebAssembly.Memory({initial:1});
  let freed;
  const module = {HEAPU8:new Uint8Array(memory.buffer), _malloc:() => 1024, _free:p => { freed = p; }};
  const original = fixture();
  const probe = instrument({module}, original, words);
  try {
    const {code, relocs} = probe.fragment;
    assert.deepEqual(original, fixture());
    assert.ok(relocs[0].offset > original.relocs[0].offset);
    assert.equal(code[relocs[0].offset], 0x04);
    const run = runBody(code, memory);
    probe.reset();
    run(0);
    assert.deepEqual(probe.read(), {loads:[31], stores:[31], matches:[]});
    probe.reset();
    run(16);
    assert.deepEqual(probe.read(), {loads:[31,4,31], stores:[31,4], matches:[31]});
    run(16);
    assert.throws(() => probe.read(), /repeated/);
  } finally {
    probe.close();
  }
  assert.equal(freed, 1024);
});

test('an output-only load can be removed while its store and the true dependency remain', () => {
  const memory = new WebAssembly.Memory({initial:1});
  const module = {HEAPU8:new Uint8Array(memory.buffer), _malloc:() => 1024, _free() {}};
  const original = fixture();
  const probe = instrument({module}, original, words, {inputsOnly:true});
  try {
    assert.deepEqual(original, fixture());
    assert.deepEqual([...probe.plain.code], [
      1, 39, 0x7f, ...load31, ...store31, 0x20, 0, 0x04, 0x40,
      1, 1, 1, 1, 1, 1, 1, // seven nops replace only the old load of r4
      ...load31, ...store4, 0x0b, 0x0b
    ]);
    assert.deepEqual(probe.plain.relocs, original.relocs);
    const run = runBody(probe.fragment.code, memory);
    run(16);
    assert.deepEqual(probe.read(), {loads:[31,31], stores:[31,4], matches:[31]});
  } finally {
    probe.close();
  }
});

test('reject unsupported instructions, truncated operands, stale offsets and unexpected register layouts', () => {
  for (const mutate of [
    f => { f.code[3] = 0x10; }, // helper call
    f => { f.code = f.code.slice(0, 8); }, // inside a two-byte memory offset
    f => { f.code[10] = 38; }, // load r31 into the wrong local
    f => { f.relocs[0].offset--; }, // local.get immediate
    f => { f.relocs[0].kind = 'heap'; },
    f => { f.entries.pop(); }
  ]) {
    const fragment = fixture();
    mutate(fragment);
    assert.throws(() => instrument({}, fragment, words), /Wasm|GPR|relocation|deep-equal/);
  }
});
