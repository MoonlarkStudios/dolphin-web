// SPDX-License-Identifier: GPL-2.0-or-later
// Compare independent compiler entry points without linking Dolphin.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {analysisCompiler} from '../../test/rust-regions/analysis.js';
import {directCompiler} from '../../test/rust-regions/direct.js';
import {spliceExpressions} from '../../test/rust-regions/expressions.js';

const release = new URL('../target/wasm32-unknown-unknown/release/', import.meta.url);
const wasm = file => new WebAssembly.Module(readFileSync(new URL(file, release)));
const module = wasm('examples/analysis_worker.wasm');
const analyze = analysisCompiler(module);
const direct = directCompiler(wasm('compiler_worker.wasm'));
const entry = 0x8000_1000;
const words = [0x3863_0001, 0x4182_0010, 0x3863_0001, 0x4800_0010];
const hash = '48e2113bac4b1956';
assert.deepEqual(WebAssembly.Module.imports(module), ['read', 'publish'].map(name =>
  ({module:'analysis', name, kind:'function'})));

function fixture(codegenMask, layout, optimized) {
  const packet = new Uint32Array(66);
  packet.set([0x31414e41, 66, entry, codegenMask, layout, 0xac4b1956, 0x48e2113b, 2]);
  for (const i of [0, 1]) {
    const start = entry + i * 8;
    const at = 8 + 29 * i;
    packet.set([start, start + 8, 2, 0, 2], at);
    packet.set([start, words[2 * i], 1, 0x940, 0xffff_ffff, 8, 8], at + 5);
    packet.set([start + 4, words[2 * i + 1], 1, 0x942, start + 20], at + 17);
  }
  return {entry, codegenMask, layout, optimized, packet, words, hash, compilerVersion:0x72c00025};
}

for (const optimized of [false, true]) {
  const original = direct({entry, words, optimized, layout:86467364, compilerVersion:37, codegenMask:136773632});
  assert.ok(original);
  for (const [mask, layout] of [[0x48270000, 0x225b3795], [0xc8270000, 0x9ad4b883]]) {
    const input = fixture(mask, layout, optimized);
    const copy = structuredClone(input);
    const expected = {...original, layout};
    assert.deepEqual(analyze(input), expected);
    assert.deepEqual(input, copy);
    const altered = input.packet.slice();
    altered[14] ^= 1;
    for (const change of [{packet:altered}, {packet:altered, words:words.with(0, altered[14])},
      {packet:input.packet.subarray(1)}, {hash:'0000000000000000'}, {hash:'48e2113bac4b1957'},
      {compilerVersion:0x72800025}, {layout:0xec9e7a63}, {optimized:1}])
      assert.equal(analyze({...input, ...change}), null);
    assert.deepEqual(analyze(input), expected);
  }
}

const unexpected = () => assert.fail('unexpected memory access');
const {analysis_v1:emit} = new WebAssembly.Instance(module,
  {analysis:{read:unexpected, publish:unexpected}}).exports;
for (const [count, flags] of [[0, 0], [65, 1], [67, 0], [-1, 1], [66, 2]])
  assert.equal(emit(entry, 0x72c00025, 0x48270000, 0x225b3795, BigInt('0x' + hash), count, flags), 0);
console.log('Both analyzed compiler modes matched both direct fragment plans');

// The second change grows. An offset between changes must move by the
// first delta alone, and duplicated hint sites retain their original order.
const code = Uint8Array.from({length:80}, (_, i) => i);
const relocs = [
  {kind:'hint', offset:50, likely:true},
  {kind:'dispatch', offset:25},
  {kind:'hint', offset:50, likely:false},
  {kind:'jump', offset:5, targetPc:entry},
  {kind:'heap', offset:60, name:'ram', form:'offset'}
];
const edits = [
  {start:10, end:20, bytes:Uint8Array.of(2, 1)},
  {start:40, end:44, bytes:new Uint8Array(7)}
];
const before = structuredClone({code, relocs});
const result = spliceExpressions({code, relocs}, edits);
assert.deepEqual(result.relocs.map(r => r.offset), [45, 17, 45, 5, 55]);
assert.deepEqual([...result.code], [...code.slice(0, 10), 2, 1, ...code.slice(20, 40),
  ...edits[1].bytes, ...code.slice(44)]);
for (const r of [{kind:'hint', offset:10}, {kind:'hint', offset:43},
  {kind:'jump', offset:6}, {kind:'import', offset:39}, {kind:'heap', offset:76}])
  assert.equal(spliceExpressions({code, relocs:[...relocs, r]}, edits), null);
for (const invalid of [[], edits.toReversed(), [edits[0], edits[0]]])
  assert.equal(spliceExpressions({code, relocs}, invalid), null);
assert.deepEqual({code, relocs}, before);
console.log('Expression splices preserved untouched bytes and relocation ordering');
