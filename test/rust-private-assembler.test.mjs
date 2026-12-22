// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';
import {digest} from '../scripts/player-package.mjs';
import {loadPrivateAssembler, privateAssembler, privateBodies} from './rust-regions/private-assembler.mjs';

const zero = [128, 128, 128, 128, 0];
const layout = 0x225b3795;
const state = {params:['i32'], results:['i32']};
const options = {helpers:{start:state, coldOnly:state}, memoryPages:1, sharedMemory:false,
  pcOffset:0, fragmentEntries:true};

function owner(entry = 64) {
  return {entry, entries:[entry], layout, heapBases:[256, 512],
    code:Uint8Array.of(0, 32, 0, 16, ...zero, 18, ...zero, 11),
    relocs:[{kind:'import', name:'start', offset:4}, {kind:'cold', offset:10}],
    cold:{
      code:Uint8Array.of(0, 32, 0, 4, 64, 11, 65, 128, 130, 128, 128, 0, 16, ...zero, 11),
      relocs:[{kind:'hint', offset:3, likely:false},
        {kind:'heap', name:'ram_base', form:'const', offset:7},
        {kind:'import', name:'coldOnly', offset:13}]}};
}

const plain = {entry:32, entries:[32, 36], layout, code:Uint8Array.of(0, 65, 17, 11), relocs:[]};

test('private functions follow all owners and cannot declare ownership or private children', () => {
  const a = owner(), b = owner(16);
  const original = [a, plain, b];
  const before = structuredClone(original);
  const {siblings, allBodies} = privateBodies(original);
  assert.deepEqual([...siblings], [[0,3], [2,4]]);
  assert.deepEqual(allBodies, [...original, a.cold, b.cold]);
  assert.deepEqual(original, before);
  for (const cold of [null, {}, {...a.cold, entries:[16]}, {...a.cold, layout:1},
    {...a.cold, code:new Uint8Array()}, {...a.cold, relocs:a.relocs}, {...a.cold, relocs:null}])
    assert.throws(() => privateBodies([{...a, cold}]), /private region body/);
  assert.throws(() => privateBodies([{...plain, cold:a.cold}]), /private region body/);
  assert.throws(() => privateAssembler('export function assembleRegion() {}'), /assembler source/);
});

// The source-only CI job has no external player. Verify the pinned
// assembler before importing it wherever the upstream checkout exists.
const file = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/src/aot-region-module.js';
const pinned = process.env.DOLPHIN_SOURCE || existsSync(file);
const source = pinned && readFileSync(file, 'utf8');
if (pinned) assert.equal(digest(source), 'd94db9653c81c2dff73d5fa715118c21a5c5f0c00a39c2b1ade0095db8a5e340');
const skip = !source && 'Set DOLPHIN_SOURCE to the pinned wasm-dolphin checkout';
const original = source && await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const linked = source && await loadPrivateAssembler(source);

for (const chain of [false, true]) {
  test(`private calls preserve entry slots, hints and rebasing (chain=${chain})`, {skip}, () => {
    const opts = {...options, chain};
    const a = owner(), b = owner(16);
    // A private jump can still reach a public interior entry.
    b.cold = {code:Uint8Array.of(0, 32, 0, 18, ...zero, 11),
      relocs:[{kind:'jump', offset:4, targetPc:36}]};
    const group = [a, plain, b];
    const before = structuredClone(group);
    const result = linked.assembleRegion(group, opts);
    assert.deepEqual(group, before);
    assert.deepEqual(result.helpers, ['coldOnly', 'start']);
    assert.deepEqual(result.entries, [[16,2], [32,1], [36,1], [64,0]]);
    assert.equal(result.hintsDropped, 0);
    assert.equal(result.hintsConflicting, 0);
    const memory = new WebAssembly.Memory({initial:1, maximum:1});
    const pc = new Uint32Array(memory.buffer);
    const env = {memory, start:p => p, coldOnly:base => base + 3, region_chain:() => 0,
      table:new WebAssembly.Table({initial:0, element:'anyfunc'})};
    const run = bytes => {
      const mod = new WebAssembly.Module(bytes);
      const custom = key => WebAssembly.Module.customSections(mod, key)[0];
      assert.deepEqual(linked.regionModuleEntries(mod), [16,32,36,64]);
      assert.equal(linked.regionModuleLayout(mod), layout);
      assert.deepEqual([...new Uint32Array(custom(linked.REGION_ENTRY_FRAGMENTS_SECTION))], [2,1,1,0]);
      // Two helpers, optional chain import, three dispatch/stub functions, three public bodies.
      assert.deepEqual([...new Uint8Array(custom('metadata.code.branch_hint'))], [1,8+Number(chain),1,3,1,0]);
      assert.ok(Buffer.from(custom('name')).includes('paired_cold_0'));
      const {f, fragments} = new WebAssembly.Instance(mod, {env}).exports;
      assert.equal(fragments.length, 3);
      assert.equal(fragments.get(2)(0), 17);
      pc[0] = 12;
      assert.equal(f(0), 1);
      pc[0] = 64;
      return f(0);
    };
    assert.equal(run(result.bytes), 259);
    assert.equal(linked.regionHeapOfBytes(result.bytes).sites.length, 1);
    assert.equal(run(linked.patchRegionHeap(result.bytes, {ramBase:1024, l1Base:2048})), 1027);
    assert.equal(run(result.bytes), 259);
    const ordinary = [{entry:64, entries:[64], layout, heapBases:a.heapBases, ...a.cold}, plain];
    assert.deepEqual(linked.assembleRegion(ordinary, opts), original.assembleRegion(ordinary, opts));
  });
}

test('a private ordinary call requires one site and a distinct public target', {skip}, () => {
  const f = owner();
  f.code[9] = 16;
  const call = {kind:'privateCall', offset:10, targetPc:32};
  f.relocs[1] = call;
  const unit = linked.assembleRegion([f,plain],options);
  assert.ok(WebAssembly.validate(unit.bytes));
  const [names] = WebAssembly.Module.customSections(new WebAssembly.Module(unit.bytes),'name');
  assert.ok(Buffer.from(names).includes('r00000020_return_00000040'));
  assert.deepEqual(unit.entries,[[32,1],[36,1],[64,0]]);
  for (const mutate of [
    g => delete g.cold,
    g => g.code[9] = 18,
    g => g.relocs[1].targetPc = 64,
    g => g.relocs[1].targetPc = 96,
    g => g.relocs.push(call),
    g => g.relocs.push({kind:'cold',offset:10}),
    g => g.cold.relocs.push(call),
  ]) {
    const g = structuredClone(f);
    mutate(g);
    assert.throws(() => linked.assembleRegion([g,plain],options),/private ordinary call|private region body/);
  }
});

test('private dispatch reaches the chain stub on an internal miss only', {skip}, () => {
  const f = owner();
  f.cold = {code:Uint8Array.of(0, 32, 0, 18, ...zero, 11), relocs:[{kind:'dispatch', offset:4}]};
  const {bytes} = linked.assembleRegion([f], {...options, chain:true, names:false, fragmentEntries:false});
  const mod = new WebAssembly.Module(bytes);
  for (const section of ['name', linked.REGION_ENTRY_FRAGMENTS_SECTION])
    assert.equal(WebAssembly.Module.customSections(mod, section).length, 0);
  let chains = 0;
  const env = {memory:new WebAssembly.Memory({initial:1, maximum:1}),
    table:new WebAssembly.Table({initial:0, element:'anyfunc'}), start:p => p,
    region_chain:() => { ++chains; return 0; }};
  const {exports} = new WebAssembly.Instance(mod, {env});
  assert.equal(exports.f(0), 1); // external miss
  assert.equal(chains, 0);
  assert.equal(exports.fragments.get(0)(0), 0); // private body tail-dispatches PC 0
  assert.equal(chains, 1);
});

test('private calls require the exact owner, opcode and unused padded immediate', {skip}, () => {
  for (const mutate of [
    f => delete f.cold,
    f => f.code[9] = 16,
    f => f.code[10] = 129,
    f => f.relocs[1].offset = -1,
    f => f.relocs[1].targetPc = 16,
    f => f.relocs.push({...f.relocs[1]}),
    f => f.cold.code[7] = 129,
    f => f.cold.relocs[2].name = 'unknown',
  ]) {
    const f = owner();
    mutate(f);
    assert.throws(() => linked.assembleRegion([f, owner(16)], options),
      /private tail call|padded zero|reloc outside|overlapping relocs|heap site|unknown helper/);
  }
  assert.throws(() => privateAssembler(source + source), /assembler source/);
  assert.throws(() => privateAssembler(privateAssembler(source)), /assembler source/);
});
