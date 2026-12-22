// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';
import {privateAssembler} from './rust-regions/private-assembler.mjs';
import {loadPrivateFpAssembler, outlineFp, privateFpAssembler} from './rust-regions/private-fp.js';

const layout = 0x225b3795;
const zero = [128,128,128,128,0];
const add = 0xec22182a;
const params = Array(5).fill('i32');
const options = {helpers:{fp:{params,results:['i32']}}, memoryPages:1, sharedMemory:false,
  pcOffset:0, fragmentEntries:true};

function constant(i) {
  return [65, 128 | i & 127, 128 | i >>> 7 & 127, 128 | i >>> 14 & 127,
    128 | i >>> 21 & 127, (i >> 28) & 127];
}

function fixture({entry = 64, count = 4, outer = true, inner = false, word = add, repeat = false} = {}) {
  const code = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127];
  const relocs = [];
  code.push(65,47,33,58, 65,7,33,39); // downcount and dirty r31
  // A complete apparent site inside a SIMD constant must be ignored.
  code.push(253,12, 65,0,32,0,32,58,54,2,240,5,16,...zero,26);
  function fallback(i) {
    code.push(5, 32,0,32,39,54,2,144,1, 32,0, ...constant(word),
      ...constant(entry + (repeat ? 0 : 4*i)), 65,i+1, 65,0, 32,0,32,58,54,2,240,5,16);
    relocs.push({kind:'import',name:'fp',offset:code.length});
    code.push(...zero, 32,0,40,2,240,5,33,58);
    relocs.push({kind:'hint',likely:false,offset:code.length});
    code.push(4,64,65,2,15,11,11);
  }
  for (let i = 0; i < count; ++i) {
    code.push(65,Number(outer),4,64,65,Number(inner),4,64);
    fallback(i);
    fallback(i);
  }
  relocs.push({kind:'heap',name:'ram_base',form:'const',offset:code.length + 1});
  code.push(...constant(256),26);
  while (code.length < 4093) code.push(1);
  code.push(32,58,11);
  return {entry, entries:[entry], layout, heapBases:[256,512], code:Uint8Array.from(code), relocs};
}

test('move only duplicated arithmetic sites with intact labels, imports and shared frame', () => {
  const f = fixture();
  f.relocs.reverse();
  const before = structuredClone(f);
  const {fragment, sites, pairs} = outlineFp(f);
  assert.deepEqual(f,before);
  assert.equal(fragment.code.length, 4096 - 8*8);
  assert.equal(fragment.entries,f.entries);
  assert.equal(fragment.heapBases,f.heapBases);
  assert.equal(pairs,4);
  assert.equal(sites.length,8);
  const expected = f.relocs.map(r => {
    const offset = r.offset - 8*f.relocs.filter(s => s.kind === 'import' && s.offset <= r.offset).length;
    return r.kind === 'import' ? {kind:'privateFp',offset} : {...r,offset};
  });
  assert.deepEqual(fragment.relocs,expected);
  for (const at of sites)
    assert.deepEqual([...fragment.code.slice(at-2,at+6)],[32,58,16,...zero]);
  assert.equal(outlineFp(fragment),null);
  for (const input of [fixture({count:3}), fixture({repeat:true}), fixture({word:0xc0230000}),
    {...f,layout:0x9ad4b883}, {...f,code:f.code.slice(1)}]) assert.equal(outlineFp(input),null);
});

test('ambiguous or missing evidence and unsupported streams decline before publication', () => {
  for (const mutate of [
    f => f.relocs.push({kind:'import',name:'fp',offset:40}), // SIMD immediate
    f => f.relocs.push({...f.relocs[0]}),
    f => f.relocs[0].name = 'fma',
    f => ++f.relocs[0].offset,
    f => ++f.relocs[1].offset,
    f => f.code[f.relocs[0].offset + 4] = 1,
    f => f.code[f.relocs[0].offset - 10] = 1, // fifth argument
    f => f.code[f.relocs[0].offset - 2] = 6, // frame offset
    f => f.code[f.relocs[0].offset + 12] = 57, // reloaded local
    f => f.code[f.relocs[1].offset + 3] = 1, // halt status
    f => f.code[17] = 1,
    f => f.code[4095] = 65,
    f => f.code[4020] = 11,
    f => f.code.set([65,128,128,128,128,8],4020),
    f => f.code.set([253,255,127],4020),
    f => f.code.set([40,64,0,0],4020),
    f => f.code.set([253,0,64,0,0],4020),
    f => f.code.set([14,255,255,255,255,15],4020),
  ]) {
    const f = fixture();
    mutate(f);
    const before = structuredClone(f);
    assert.equal(outlineFp(f),null);
    assert.deepEqual(f,before);
  }
  assert.throws(() => privateFpAssembler(''),/assembler source/);
});

// Source-only CI can still exercise the fragment analysis without a build.
const file = 'libretro-build/host-regions/devices/aot-region-module.js';
const skip = !existsSync(file) && 'Needs the staged region assembler';
test('a single private shim observes all downcounts and propagates the exact halt result', {skip}, async () => {
  const source = readFileSync(file,'utf8');
  const plain = await import('data:text/javascript,' + encodeURIComponent(source));
  const original = [fixture(),fixture({entry:128,outer:false}),fixture({entry:192,inner:true})];
  const edits = original.map(f => outlineFp(f).fragment);
  for (const chain of [false,true]) {
    const opts = {...options,chain};
    const linked = await loadPrivateFpAssembler(source);
    const baseline = plain.assembleRegion(original,opts);
    assert.deepEqual(linked.assembleRegion(original,opts),baseline);
    const result = linked.assembleRegion(edits,opts);
    assert.deepEqual(result.helpers,['fp']);
    assert.deepEqual(result.entries,baseline.entries);
    assert.equal(result.hintsDropped,0);
    assert.equal(linked.regionHeapOfBytes(result.bytes).sites.length,3);
    const bytes = linked.patchRegionHeap(result.bytes,{ramBase:1024,l1Base:2048});
    const mod = new WebAssembly.Module(bytes);
    const names = new TextDecoder().decode(WebAssembly.Module.customSections(mod,'name')[0]);
    assert.equal(names.split('private_fp').length,2);
    const memory = new WebAssembly.Memory({initial:1,maximum:1});
    const state = new Int32Array(memory.buffer);
    let n, halt;
    function fp(ptr,word,pc,cycles,last) {
      assert.deepEqual([ptr,word >>> 0,pc,cycles,last],[0,add,state[0] + 4*n,n+1,0]);
      assert.equal(state[144/4],7);
      assert.equal(state[752/4],47-n);
      --state[752/4];
      return ++n === halt ? -3 : 0;
    }
    const env = {memory,fp,table:new WebAssembly.Table({initial:0,element:'anyfunc'}),region_chain:() => 0};
    const {f,fragments} = new WebAssembly.Instance(mod,{env}).exports;
    assert.equal(fragments.length,3);
    for (const stop of [0,3]) {
      for (const {entry} of original) {
        state[0] = entry;
        n = 0;
        halt = stop;
        assert.equal(f(0), entry === 192 ? 47 : stop ? 2 : 43);
        assert.equal(n,entry === 192 ? 0 : stop || 4);
      }
    }
    const helpers = {fp:{params:params.slice(1),results:['i32']}};
    assert.throws(() => linked.assembleRegion(edits,{...opts,helpers}), /FP helper signature/);
    const forged = structuredClone(edits);
    forged[0].code[forged[0].relocs[0].offset-1] = 18;
    assert.throws(() => linked.assembleRegion(forged,opts), /private FP call/);
  }
});

test('the shared helper follows private siblings without gaining a table slot', {skip}, async () => {
  const source = privateAssembler(readFileSync(file,'utf8'));
  const linked = await loadPrivateFpAssembler(source);
  const other = {entry:128,entries:[128],layout,code:Uint8Array.of(0,32,0,18,...zero,11),
    relocs:[{kind:'cold',offset:4}],cold:{code:Uint8Array.of(0,65,29,11),relocs:[]}};
  const edit = outlineFp(fixture()).fragment;
  const result = linked.assembleRegion([edit,other],options);
  const memory = new WebAssembly.Memory({initial:1,maximum:1});
  const env = {memory,fp:() => 1};
  const {fragments} = new WebAssembly.Instance(new WebAssembly.Module(result.bytes),{env}).exports;
  assert.equal(fragments.length,2);
  assert.equal(fragments.get(0)(0),2);
  assert.equal(fragments.get(1)(0),29);
});
