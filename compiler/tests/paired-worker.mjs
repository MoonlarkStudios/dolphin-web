// SPDX-License-Identifier: GPL-2.0-or-later
// Differential ABI checks against the unmodified engineering workers.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../target',import.meta.url));
const load = name => new WebAssembly.Module(readFileSync(join(target,'wasm32-unknown-unknown/release',name)));
const paired = load('paired_worker.wasm');
const pc = 0x80000000;

test('the lab module exposes only the two direct paired operations', () => {
  const imports = WebAssembly.Module.imports(paired).map(i => [i.module,i.name,i.kind]);
  assert.deepEqual(imports.sort(),[
    ['census','read','function'], ['census','sites','function'],
    ['guard','publish','function'], ['guard','read','function']
  ]);
  const functions = WebAssembly.Module.exports(paired).filter(e => e.kind === 'function');
  assert.deepEqual(functions.map(e => e.name).sort(),['paired_body_v1','paired_slot_v1']);
});

// Run many requests on one instance. Each entry must use only its own
// namespace, make one bounded copy, and publish only on success.
function runner(module, scan) {
  const Type = scan ? Uint8Array : Uint32Array;
  const unused = () => assert.fail('wrong paired namespace');
  let input, read, result;
  function copy(ptr,count) {
    assert.ok(ptr > 0 && !read && count === input.length);
    new Type(memory.buffer,ptr,count).set(input);
    read = true;
  }
  function publish(ptr,n) {
    assert.ok(ptr > 0 && read && !result);
    if (scan) {
      assert.equal(n,2);
      result = new Uint32Array(memory.buffer,ptr,2*n).slice();
    } else {
      assert.ok(n > 20 && n <= 65536);
      result = new Uint8Array(memory.buffer,ptr,n).slice();
    }
  }
  const exports = new WebAssembly.Instance(module,{
    census:scan ? {read:copy,sites:publish} : {read:unused,sites:unused},
    guard:scan ? {read:unused,publish:unused} : {read:copy,publish}
  }).exports;
  const {memory} = exports;
  const run = scan ? exports.paired_slot_v1 : exports.paired_body_v1;
  assert.equal(run.length,scan ? 1 : 2);
  const initial = memory.buffer;
  assert.ok(initial instanceof ArrayBuffer);
  return (source,entry = pc) => {
    input = source;
    read = false;
    result = null;
    const status = scan ? run(input.length) : run(input.length,entry);
    assert.equal(status,Number(!!result));
    assert.equal(read,input.length > 0 && input.length <= (scan ? 262144 : 256));
    assert.equal(memory.buffer,initial);
    return result;
  };
}

test('direct prefixes, helper offsets and refusals match paired_guard', () => {
  const legacy = runner(load('examples/paired_guard.wasm'),false);
  const lab = runner(paired,false);
  const loadPair = 0xe0230000, multiply = 0x10210058, storePair = 0xf0240000, ret = 0x4e800020;
  for (const words of [
    [loadPair,ret], [loadPair,multiply,storePair,ret],
    [loadPair,...Array(48).fill(multiply),storePair,ret],
    [loadPair,...Array(253).fill(0x38630004),storePair,ret]
  ]) {
    const input = Uint32Array.from(words);
    const expected = legacy(input);
    assert.ok(expected);
    assert.deepEqual(lab(input),expected);
    for (const invalid of [pc+2,0xfffffffc]) {
      assert.equal(legacy(input,invalid),null);
      assert.equal(lab(input,invalid),null);
    }
  }
  for (const words of [[],[ret],[loadPair],[storePair,ret],[multiply,loadPair,ret],Array(257).fill(0)]) {
    const input = Uint32Array.from(words);
    assert.equal(legacy(input),null);
    assert.equal(lab(input),null);
  }
});

// A one-entry FP-gated dispatcher, padded with nops to exercise every
// input tier. The sole slot must precede the original four-cycle return.
const flush = [32,0,32,56,54,2,0, 32,0,32,56,54,2,4, 32,0,32,58,54,2,240,5];
const table = [32,56,65,128,128,128,128,120,107,65,2,120,14,1,0,1];
const head = [
  9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127,
  32,0,45,0,245,5,65,2,113,4,64,65,1,15,11,
  32,0,40,2,0,33,56, 32,0,40,2,0,33,57, 32,0,40,2,240,5,33,58,
  32,0,40,2,8,65,128,192,0,113,69,33,64,
  2,64,3,64,2,64,2,64, 32,64,4,64,2,64,2,64,...table,11,
  ...flush,65,1,15,11,11,...table,11
];
const tail = [
  32,57,33,56,32,58,65,4,107,34,58,65,0,76,13,2,65,1,33,63,12,1,11,
  ...flush,32,63,32,0,40,2,160,145,5,65,0,71,113,4,64,65,3,15,11,
  32,0,18,128,128,128,128,0,11,11,...flush,65,0,11
];

test('slot proof and rejection match region_census at each input threshold', () => {
  const legacy = runner(load('examples/region_census.wasm'),true);
  const lab = runner(paired,true);
  for (const n of [head.length+1+tail.length,4096,4097,32768,32769,262144]) {
    const code = new Uint8Array(n).fill(1);
    code.set(head);
    code.set(tail,n-tail.length);
    const expected = Uint32Array.of(pc,head.length,4,n-tail.length);
    assert.deepEqual(legacy(code),expected);
    assert.deepEqual(lab(code),expected);
    code[n-tail.length+7] = 0;
    assert.equal(legacy(code),null);
    assert.equal(lab(code),null);
  }
  for (const n of [0,1,262145]) {
    assert.equal(legacy(new Uint8Array(n)),null);
    assert.equal(lab(new Uint8Array(n)),null);
  }
});
