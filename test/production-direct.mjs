// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic PPR1 handoff and execution through the release Rust compiler.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createDirect} from '../browser/compiler/direct/index.js';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../compiler/target',import.meta.url));
const module = new WebAssembly.Module(readFileSync(join(target,'wasm32-unknown-unknown/release/paired_worker.wasm')));
const entry = 0x80000000, ram = 131072, trailer = 1024;
const key = {compilerVersion:0x72e00026,codegenMask:0x48270000,layout:0x225b3795};
const program = [0xe0230000,0x10210058,...Array(47).fill(0x38a50001),0xf0240000,0x4e800020];
const memory = new WebAssembly.Memory({initial:386,maximum:386,shared:true});
const {buffer} = memory;

// The original and batch shells return distinct sentinels on refusal.
// The slot reader must parse both guards and the signed 51-cycle charge.
const flush = [32,0,32,56,54,2,0,32,0,32,56,54,2,4,32,0,32,58,54,2,240,5];
const table = [32,56,65,128,128,128,128,120,107,65,2,120,14,1,0,1];
const head = [
  9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127,
  32,0,45,0,245,5,65,2,113,4,64,65,1,15,11,
  32,0,40,2,0,33,56,32,0,40,2,0,33,57,32,0,40,2,240,5,33,58,
  32,0,40,2,224,5,65,128,192,0,113,69,33,64,
  2,64,3,64,2,64,2,64,32,64,4,64,2,64,2,64,...table,11,
  ...flush,65,1,15,11,11,...table,11
];
const tail = [
  32,57,33,56,32,58,65,51,107,34,58,65,0,76,13,2,65,1,33,63,12,1,11,
  ...flush,32,63,32,0,40,2,160,145,5,65,0,71,113,4,64,65,3,15,11,
  32,0,18,128,128,128,128,0,11,11,...flush,65,0,11
];

function fixture({settings = key,words = program,fused = 1,worker = module} = {}) {
  const controller = new AbortController();
  const view = new DataView(buffer,ram);
  words.forEach((word,i) => view.setUint32(4*i,word));
  view.setUint32(204,0); // padding belongs to the hash, never the emitted body
  const plan = {entry,ranges:[[entry,entry+208]],hash:'123456789abcdef0'};
  const proof = new Uint32Array(buffer,trailer,57);
  proof.set([0x31525050,entry,entry+208,0x9abcdef0,0x12345678,key.codegenMask,...words]);
  const core = {
    HEAPU8:new Uint8Array(buffer),key:{...settings},bases:[ram,65536],
    _malloc:() => 64,_free() {},_DolphinWeb_AotRamReady:() => 1,
    _DolphinWeb_FusedMadd:() => fused,_DolphinWeb_AotLayoutHash:() => core.key.layout,
    _DolphinWeb_JitStateLayout:p => new Uint32Array(buffer,p,4).set([0,4,752,1])
  };
  const api = {
    signal:controller.signal,coreAotKeyParts:c => c.key,coreHeapBases:c => c.bases.slice(),
    regionHash:read => [...words,0].every((w,i) => read(entry+4*i) === w) ? '123456789abcdef0' : null
  };
  const direct = createDirect(core,settings,worker,api);
  const code = Uint8Array.of(...head,1,65,9,15,...tail);
  const fragment = {entry,entries:[entry],code,layout:key.layout,heapBases:core.bases.slice(),
    relocs:[{kind:'dispatch',offset:code.length-32}]};
  const result = {entry,fragment};
  const owner = {...fragment,entries:[entry]};
  const batch = {...owner,code:Uint8Array.of(...head,65,7,15,...tail),
    relocs:[{kind:'dispatch',offset:code.length-33}]};
  const capture = () => direct.capture(core,plan,fragment,trailer);
  const remember = () => direct.remember(plan,result);
  const lower = () => direct.lower([owner],[batch])[0];
  return {controller,view,plan,proof,core,direct,result,owner,batch,capture,remember,lower};
}

test('only the regular fused FPRF-off compiler may read PPR1',() => {
  for (const option of [
    {fused:0},{worker:null},{settings:{...key,compilerVersion:0x72e00025}},
    {settings:{...key,compilerVersion:0x72c00026}},
    {settings:{...key,compilerVersion:0x72800025}},{settings:{...key,layout:0x9ad4b883}},
    {settings:{...key,codegenMask:0xc8270000,layout:0x9ad4b883}}
  ]) {
    const f = fixture(option);
    assert.equal(f.direct.supported,false);
    f.capture();
    f.remember();
    assert.equal(f.lower(),f.batch);
  }
});

test('bad headers, unsupported guest words and source changes leave C++ in place',() => {
  for (const edit of [
    ...[0,1,2,3,4,5,6,56].map(i => f => f.proof[i]++),
    f => f.view.setUint32(204,1),f => f.plan.ranges[0][1] += 4,
    f => f.plan.hash = '123456789abcdef1',f => f.result.fragment.entries.push(entry+4)
  ]) {
    const f = fixture();
    edit(f);
    f.capture();
    f.remember();
    assert.equal(f.lower(),f.batch);
  }
  const unsupported = fixture({words:program.with(1,0x10210059)}); // record bit
  unsupported.capture();
  unsupported.remember();
  assert.equal(unsupported.lower(),unsupported.batch);
  assert.ok(unsupported.direct.supported);
});

test('ownership, continuation, frame and liveness must survive entry claiming',() => {
  for (const edit of [
    f => f.controller.abort(),f => f.view.setUint32(204,1),f => f.view.setUint32(0,1),
    f => f.plan.hash = '123456789abcdef1',f => f.result.codeChanged = true,
    f => f.result.resume = () => {},f => f.result.budgetRefused = 1,
    f => f.result.continuations = [{}],f => f.core.bases[1] += 4,
    f => f.core.key.layout++,f => f.core.key.codegenMask++,f => f.core._DolphinWeb_FusedMadd = () => 0,
    f => f.owner.entries.length = 0,f => f.owner.code[head.length]++,
    f => f.owner.relocs[0].offset--,f => f.owner.code = f.owner.code.slice(),
    f => f.batch.code[23]++,f => f.batch.code[f.batch.code.length-tail.length+7]--,
    f => f.batch.relocs[0].kind = 'jump',f => f.batch.entries = [entry]
  ]) {
    const f = fixture();
    f.capture();
    f.remember();
    edit(f);
    assert.equal(f.lower(),f.batch);
  }
  const missing = fixture();
  missing.capture();
  assert.equal(missing.lower(),missing.batch);
});

function link({code,relocs},helper) {
  const bytes = code.slice();
  for (const r of relocs) {
    if (r.kind === 'heap') continue;
    assert.equal(bytes[r.offset-1],r.kind === 'dispatch' ? 18 : 16);
    bytes[r.offset] = r.kind === 'dispatch' ? 130 : r.name === 'fp' ? 129 : 128;
  }
  const size = n => n < 128 ? [n] : [128|(n&127),...size(n>>>7)];
  const section = (id,data) => [id,...size(data.length),...data];
  const body = Uint8Array.of(0,97,115,109,1,0,0,0,
    ...section(1,[2,96,5,127,127,127,127,127,1,127,96,1,127,1,127]),
    ...section(2,[4,1,109,1,105,0,0,1,109,1,102,0,0,1,109,1,100,0,1,
      1,109,1,109,2,3,...size(386),...size(386)]),
    ...section(3,[1,1]),...section(7,[1,1,102,0,3]),...section(10,[1,...size(bytes.length),...bytes]));
  return new WebAssembly.Instance(new WebAssembly.Module(body),{m:{
    m:memory,d:() => 8,i:(...args) => helper('interpret',...args),f:(...args) => helper('fp',...args)
  }}).exports.f;
}

test('the borrowed candidate runs with precise exits in either shell, without altering claims',() => {
  for (const compiled of [false,true]) {
    const f = fixture();
    assert.ok(f.direct.supported);
    const owner = compiled ? f.batch : f.owner;
    const before = structuredClone(owner);
    f.capture();
    f.proof.fill(0); // translator already reused its scratch
    f.remember();
    const [changed] = f.direct.lower([f.owner],[owner]);
    assert.notEqual(changed,owner);
    assert.deepEqual(owner,before);
    assert.equal(f.direct.lower([f.owner],[owner])[0],owner);
    assert.equal(changed.entries,owner.entries);
    assert.equal(changed.relocs.length,owner.relocs.length+52);
    const state = new Uint32Array(buffer,0,32768);
    const calls = [];
    const run = link(changed,(kind,ptr,a,b,c,d) => {
      calls.push({kind,ptr,a,b,c,d});
      state[0] = 0x80000100;
      state[752/4] -= kind === 'fp' ? c : d;
      return 1; // halt after a simulated precise fault
    });
    function prepare(budget = 52,depth = 0) {
      state.fill(0);
      state[0] = entry;
      state[8] = entry+0x1000;
      state[9] = entry+0x1010;
      state[736/4] = 0x2030;
      state[752/4] = budget;
      state[864/4] = entry+7;
      state[4512/4] = 0x80000000;
      state[84128/4] = depth;
      f.view.setFloat32(0x1000,2);
      f.view.setFloat32(0x1004,-3);
      f.view.setFloat32(0x1010,9);
      f.view.setFloat32(0x1014,11);
    }
    for (const [budget,depth,status] of [[52,0,8],[52,1,3],[51,1,0],[1,0,0]]) {
      prepare(budget,depth);
      assert.equal(run(0),status);
      assert.deepEqual([state[0],state[1],state[10],state[752/4]|0],[entry+4,entry+4,47,budget-51]);
      assert.deepEqual([f.view.getFloat32(0x1010),f.view.getFloat32(0x1014)],[4,-6]);
    }
    for (const [offset,value] of [[4480,1],[748,0x80],[740,1],[4512,0],[32,0],[736,0x2031]]) {
      prepare();
      state[offset/4] = value;
      const snapshot = state.slice();
      assert.equal(run(0),compiled ? 7 : 9);
      assert.deepEqual(state,snapshot);
      assert.equal(f.view.getFloat32(0x1010),9);
    }
    assert.deepEqual(calls,[]);
    prepare();
    f.view.setFloat32(0x1000,Infinity);
    assert.equal(run(0),2);
    assert.deepEqual(calls.pop(),{kind:'fp',ptr:0,a:program[1],b:entry+4|0,c:2,d:0});
    assert.deepEqual([state[0],state[752/4],state[10],f.view.getFloat32(0x1010)],[0x80000100,50,0,9]);
    prepare();
    state[9] = 0xc0001011; // unaligned cache-inhibited write
    assert.equal(run(0),2);
    assert.deepEqual(calls.pop(),{kind:'interpret',ptr:0,a:entry|0,b:program[0]|0,c:1,d:1});
    assert.deepEqual([state[0],state[752/4],state[10],f.view.getFloat32(0x1010)],[0x80000100,51,0,9]);
  }
});
