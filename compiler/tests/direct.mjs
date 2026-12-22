// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the actual unassembled body without a Dolphin checkout.
// Patch its two tail calls to stubs with different status codes. The
// pinned interpreter comparison exercises the real assembler separately.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {directCompiler} from '../../test/rust-regions/direct.js';

const binary = new URL('../target/wasm32-unknown-unknown/release/compiler_worker.wasm', import.meta.url);
const module = new WebAssembly.Module(readFileSync(binary));
const compile = directCompiler(module);
const entry = 0x8000_1000, layout = 86467364;
const words = [0x3863_0001, 0x4182_001c, 0x3863_ffff, 0x4bff_fff0];
const job = {entry, layout, words, optimized:true, compilerVersion:37, codegenMask:136773632};
const published = compile(job);
const saved = structuredClone(published);
assert.ok(published);
const otherMode = {layout:2527247686, codegenMask:2284257280};
assert.deepEqual(compile({...job, ...otherMode}), {...saved, layout:otherMode.layout});
assert.deepEqual(compile({...job, words:Uint32Array.from(words)}), saved);
for (const change of [{compilerVersion:36}, {codegenMask:otherMode.codegenMask},
  {layout:otherMode.layout}, {codegenMask:undefined, layout:undefined}, {layout:layout + 1}, {optimized:1}, {entry:-4}, {entry:entry + 2},
  {entry:0xffff_fff0}, {words:[...words, 0]}, {words:words.slice(1)}, {words:words.with(1, 2 ** 32)},
  {words:words.with(2, 0x8063_0000)}, {words:words.with(3, 0x4800_0004 | 1)}])
  assert.equal(compile({...job, ...change}), null);
assert.deepEqual(published, saved);

// The Wasm export must decline bad inputs even when bypassing the JS checks.
let calls = 0;
const {fragment_v1:emit} = new WebAssembly.Instance(module, {compiler:{publish() { ++calls; }}}).exports;
assert.equal(emit(entry, ...words, layout, 1), 1);
assert.equal(emit(entry, ...words, layout, 2), 0);
assert.equal(emit(entry, ...words, layout + 1, 1), 0);
assert.equal(emit(entry, ...words.with(0, 0), layout, 0), 0);
assert.equal(emit(entry, ...words, layout, 0), 1);
assert.equal(calls, 2);

const vector = bytes => {
  assert.ok(bytes.length < 16384);
  return [bytes.length & 127 | 128, bytes.length >> 7, ...bytes];
};
function bind({code, entries, relocs}) {
  assert.deepEqual(entries, [entry, entry + 8]);
  const [{kind:dispatch, offset:a}, {kind:jump, offset:b, targetPc}] = relocs;
  assert.deepEqual([dispatch, jump, targetPc], ['dispatch', 'jump', entry - 4]);
  const patched = code.slice();
  patched[b] = 0x81; // dispatch stub is function 0, jump stub is 1
  assert.equal(patched[a], 0x80);
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
    1,6,1,96,1,127,1,127, 3,4,3,0,0,0, 5,3,1,0,1,
    7,16,2,6,109,101,109,111,114,121,2,0,3,114,117,110,0,2,
    10,...vector([3, 4,0,65,2,11, 4,0,65,3,11, ...vector(patched)]));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
}

const state = 128;
let cases = 0;
for (const optimized of [false,true]) {
  const {run, memory} = bind(compile({...job, optimized}));
  const data = new Uint32Array(memory.buffer);
  for (const start of [entry, entry + 8, entry + 4, entry - 4]) {
    for (const budget of [-2147483648, -1, 0, 1, 2, 3, 4, 5]) {
      for (const so of [0, 2]) for (const taken of [true, false]) {
        data.fill(0x55aa55aa);
        const base = state / 4;
        data[base] = start;
        data[base + 8] = 0xffff_ffff; // r3
        data[base + 168] = taken ? 0 : 1; // low word of CR0
        data[base + 188] = budget;
        new Uint8Array(memory.buffer)[state + 757] = so;
        const expected = data.slice();
        let status = 1;
        if (!so && (start === entry || start === entry + 8)) {
          let pc = start;
          let remaining = budget;
          if (start === entry) {
            ++expected[base + 8];
            remaining = remaining - 2 | 0;
            pc = taken ? entry + 32 : entry + 8;
          }
          if (start === entry + 8 || (pc === entry + 8 && remaining > 0)) {
            --expected[base + 8];
            remaining = remaining - 2 | 0;
            pc = entry - 4;
          }
          expected[base] = expected[base + 1] = pc;
          expected[base + 188] = remaining;
          status = remaining <= 0 ? 0 : pc === entry - 4 ? 3 : 2;
        }
        assert.equal(run(state), status);
        assert.deepEqual(data, expected);
        ++cases;
      }
    }
  }
}
console.log(cases, 'direct fragment executions matched state, budgets and tail statuses');
