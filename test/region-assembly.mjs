// SPDX-License-Identifier: GPL-2.0-or-later
// Compare the assembler shipped in the player with the pinned source.
// All bodies and relocation records here are synthetic.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {read} from '../scripts/host-sources.mjs';
import {regionAssets} from '../scripts/region-assets.mjs';

const source = read('src/aot-region-module.js');
const path = 'devices/aot-region-module.js';
const staged = readFileSync('emulatorjs-build/dolphin-webgpu/'+path);
assert.deepEqual(staged,regionAssets().get(path));
const load = bytes => import('data:text/javascript;base64,'+Buffer.from(bytes).toString('base64'));
const [reference,player] = await Promise.all([load(source),load(staged)]);
const options = {helpers:{inspect:{params:['i32'],results:['i32']}},pcOffset:0,memoryPages:64};
const ramBase = 0x81234000, l1Base = 0x10000;

// Put the RAM and L1 sites near the end of the body so their module
// offsets depend on the encoded body size and the code section size.
function fragment(entry, length, target = {kind:'dispatch'}) {
  const bytes = [], relocs = [];
  function site(record, encoding) {
    relocs.push({...record,offset:bytes.length});
    bytes.push(...encoding);
  }
  bytes.push(0x41);
  site({kind:'heap',name:'ram_base',form:'const'},reference.paddedSleb(ramBase));
  bytes.push(0x1a,0x20,0,0x28,2);
  site({kind:'heap',name:'l1_base',form:'offset'},reference.paddedUleb(l1Base+12));
  bytes.push(0x1a,0x41,1);
  site({kind:'hint',likely:true},[4,0x40]);
  bytes.push(0x20,0,0x10);
  site({kind:'import',name:'inspect'},reference.paddedUleb(0));
  bytes.push(0x1a,0x41,0);
  site({kind:'hint',likely:false},[0x0d,0]);
  bytes.push(0x0b,0x20,0,target.kind === 'call' ? 0x10 : 0x12);
  site(target,reference.paddedUleb(0));
  bytes.push(0x0b);
  const code = new Uint8Array(length);
  const start = length-bytes.length;
  assert.ok(start > 0);
  code.fill(1,1,start); // no locals, then nop padding
  code.set(bytes,start);
  for (const r of relocs) r.offset += start;
  return {entry,entries:[entry],layout:0x225b3795,heapBases:[ramBase,l1Base],code,relocs};
}

function compare(fragments, flags = {}) {
  const settings = {...options,...flags};
  const before = structuredClone(fragments);
  const expected = reference.assembleRegion(fragments,settings);
  const actual = player.assembleRegion(fragments,settings);
  assert.deepEqual(fragments,before);
  assert.deepEqual(actual,expected);
  assert.ok(WebAssembly.validate(actual.bytes));
  const heap = player.regionHeapOfBytes(actual.bytes);
  assert.deepEqual(heap,reference.regionHeapOfBytes(expected.bytes));
  assert.equal(heap.sites.length,2*fragments.length);
  // Rebase across the signed boundary and check both padded LEB forms.
  const moved = {ramBase:0x20000,l1Base:0x40000};
  const patched = player.patchRegionHeap(actual.bytes,moved);
  assert.ok(WebAssembly.validate(patched));
  assert.deepEqual(player.regionHeapOfBytes(patched),{...moved,sites:heap.sites});
  assert.deepEqual(player.patchRegionHeap(patched,{ramBase,l1Base}),expected.bytes);
  return actual;
}

test('staged assembly matches across body, count and code section ULEB widths', () => {
  assert.notEqual(Buffer.compare(source,staged),0,'player must stage the revised assembler');
  // With entry 4, the two dispatchers, exit stub and count occupy 58
  // bytes before the body length. Straddle each boundary twice, first
  // for the whole section and then for the fragment's own length.
  for (const [limit,width] of [[128,1],[16384,2]]) {
    const size = limit-58-width;
    for (const n of [size-1,size,limit-1,limit]) compare([fragment(4,n)]);
  }
  // Cross the 2 MiB section boundary with ordinary bounded bodies.
  const many = Array.from({length:128},(_,i) => fragment(4*(i+1),i < 8 ? 262144 : 64));
  compare(many,{chain:true,fragmentEntries:true,names:false});
});

test('unordered sites preserve import, call, jump and branch hint semantics', () => {
  const caller = fragment(8,128,{kind:'call',targetPc:4});
  const callee = fragment(4,127,{kind:'jump',targetPc:12});
  const hints = caller.relocs.filter(r => r.kind === 'hint');
  caller.relocs.push({...hints[0]},{...hints[1],likely:true},{kind:'hint',likely:true,offset:0});
  caller.relocs.reverse();
  callee.relocs.reverse();
  const result = compare([caller,callee],{chain:true,fragmentEntries:true});
  assert.deepEqual(result.helpers,['inspect']);
  assert.deepEqual(result.entries,[[4,1],[8,0]]);
  assert.equal(result.hintsDropped,4);
  assert.equal(result.hintsConflicting,2);
});

test('duplicate and partially overlapping relocations fail without changing the input', () => {
  for (let delta = -4; delta <= 4; ++delta) {
    const f = fragment(4,128);
    const site = f.relocs[1];
    // Intervening sites prevent a check against only the last offset.
    f.relocs.push({...site,offset:site.offset+delta});
    const before = structuredClone(f);
    for (const {assembleRegion} of [reference,player]) {
      assert.throws(() => assembleRegion([f],options),{message:'region: overlapping relocs at '+(site.offset+delta)});
      assert.deepEqual(f,before);
    }
  }
});
