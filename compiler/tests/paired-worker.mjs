// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic single-entry fragments and generated paired-single bodies.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../target',import.meta.url));
const load = name => new WebAssembly.Module(readFileSync(join(target,'wasm32-unknown-unknown/release',name)));
const paired = load('paired_worker.wasm');
const pc = 0x80000000;

test('the paired module exposes only the two direct paired operations', () => {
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

test('direct prefixes have checked padded helper and heap relocations', () => {
  const run = runner(paired,false);
  const loadPair = 0xe0230000, multiply = 0x10210058, storePair = 0xf0240000, ret = 0x4e800020;
  for (const words of [
    [loadPair,ret], [loadPair,multiply,storePair,ret],
    [loadPair,...Array(48).fill(multiply),storePair,ret],
    [loadPair,...Array(253).fill(0x38630004),storePair,ret]
  ]) {
    const input = Uint32Array.from(words);
    const count = words.length - 1 + words.filter(word => word === multiply).length;
    const packet = run(input);
    const u32 = new DataView(packet.buffer);
    const fields = Array.from({length:5+count}, (_,i) => u32.getUint32(i*4,true));
    const [calls,heap,hot,cold,interpreted,...sites] = fields;
    const body = packet.subarray(fields.length * 4);
    assert.equal(calls,count);
    assert.ok(interpreted < sites[0] && sites[words.length-2] < heap && heap < cold);
    assert.equal(body[cold],0x05);
    assert.equal(body[hot],0x0b);
    assert.ok(hot > cold);
    for (const at of [heap,...sites]) {
      assert.equal(body[at-1],at === heap ? 0x41 : 0x10);
      assert.deepEqual([...body.subarray(at,at+5)],[128,128,128,128,0]);
    }
    assert.deepEqual(run(input),packet);
    for (const invalid of [pc+2,0xfffffffc]) {
      assert.equal(run(input,invalid),null);
    }
  }
  for (const words of [[],[ret],[loadPair],[storePair,ret],[multiply,loadPair,ret],Array(257).fill(0)]) {
    const input = Uint32Array.from(words);
    assert.equal(run(input),null);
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
  32,0,40,2,224,5,65,128,192,0,113,69,33,64,
  2,64,3,64,2,64,2,64, 32,64,4,64,2,64,2,64,...table,11,
  ...flush,65,1,15,11,11,...table,11
];
const tail = [
  32,57,33,56,32,58,65,4,107,34,58,65,0,76,13,2,65,1,33,63,12,1,11,
  ...flush,32,63,32,0,40,2,160,145,5,65,0,71,113,4,64,65,3,15,11,
  32,0,18,128,128,128,128,0,11,11,...flush,65,0,11
];

test('slot checks cover every allocation tier and reject stale frames', () => {
  const run = runner(paired,true);
  for (const n of [head.length+1+tail.length,4096,4097,32768,32769,262144]) {
    const code = new Uint8Array(n).fill(1);
    code.set(head);
    code.set(tail,n-tail.length);
    const expected = Uint32Array.of(pc,head.length,4,n-tail.length);
    assert.deepEqual(run(code),expected);
    code[n-tail.length+7] = 0;
    assert.equal(run(code),null);
  }
  for (const at of [17,23,52,59]) {
    const code = Uint8Array.of(...head,1,...tail);
    code[at] ^= 4;
    assert.equal(run(code),null);
  }
  for (const n of [0,1,262145]) {
    assert.equal(run(new Uint8Array(n)),null);
  }
});

// One synthetic caller with a real FP-gated dispatch and return. The
// original code and helper imports have distinct sentinel results.
function assemble(packet) {
  const body = packet.subarray(36); // four helper relocations, all to import zero
  const heap = new DataView(packet.buffer).getUint32(4,true);
  body.set([128,128,136,128,0],heap); // guest RAM starts at 128 KiB
  const locals = [11,...head.slice(1,17),3,127,32,123,30,127];
  const code = [...locals,...head.slice(19),...body,65,9,15,...tail];
  code[code.lastIndexOf(18)+1] = 129; // return_call import one
  const size = n => n < 128 ? [n] : [128 | n & 127,...size(n >>> 7)];
  const section = (id,data) => [id,...size(data.length),...data];
  const bytes = Uint8Array.of(
    0,97,115,109,1,0,0,0,
    ...section(1,[2,96,5,127,127,127,127,127,1,127,96,1,127,1,127]),
    ...section(2,[2,1,109,1,104,0,0,1,109,1,100,0,1]),
    ...section(3,[1,1]), ...section(5,[1,0,3]),
    ...section(7,[2,1,102,0,2,1,109,2,0]),
    ...section(10,[1,...size(code.length),...code])
  );
  const imports = {m:{h:() => assert.fail('unexpected helper'),d:() => 7}};
  return new WebAssembly.Instance(new WebAssembly.Module(bytes),imports).exports;
}

test('generated prefix preserves the fallback, memory order, budget and nested return', () => {
  const packet = runner(paired,false)(Uint32Array.of(0xe0230000,0x10210058,0xf0240000,0x4e800020));
  const {m,f} = assemble(packet);
  const state = new Uint32Array(m.buffer,0,32768);
  const ram = new DataView(m.buffer,131072);
  function prepare(budget,depth) {
    state.fill(0);
    state[0] = pc;
    state[8] = pc;
    state[9] = pc+4; // output overlaps the second input lane
    state[736/4] = 0x2030;
    state[752/4] = budget;
    state[864/4] = pc+7;
    state[4512/4] = 0x80000000;
    state[84128/4] = depth;
    ram.setFloat32(0,2);
    ram.setFloat32(4,-3);
    ram.setFloat32(8,9);
  }
  for (const [budget,depth,result] of [[5,0,7],[5,1,3],[4,1,0],[1,0,0]]) {
    prepare(budget,depth);
    assert.equal(f(0),result);
    assert.deepEqual([ram.getFloat32(4),ram.getFloat32(8)],[4,-6]);
    assert.equal(state[0],pc+4);
    assert.equal(state[1],pc+4);
    assert.equal(state[752/4]|0,budget-4);
    assert.equal(state[84128/4],depth);
  }
  for (const [at,value] of [[4480,1],[748,0x80],[740,1],[4512,0],[32,0],[736,0x2031]]) {
    prepare(5,0);
    state[at/4] = value;
    const before = new Uint8Array(m.buffer).slice();
    assert.equal(f(0),9);
    assert.deepEqual(new Uint8Array(m.buffer),before);
  }
});
