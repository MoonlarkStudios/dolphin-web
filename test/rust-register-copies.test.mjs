// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {copyRecords} from './rust-regions/register-copies.js';
import {additionalTrips,leafRequirements,matchCopies,ownerCopies} from './desktop/machine/call-registers.mjs';
import {checkLinkedBody} from './rust-regions/paired-replay.mjs';

const load = [32,0,40,2,144,1,33,39]; // r31
const publish = [32,0,32,8,54,2,20]; // r0
const mask = 0x80000000;

test('leaf requirements separate register-only assignments, simple memory and exact save tails', () => {
  const ret = 0x4e800020, add = 0x38630001;
  const classify = (...words) => leafRequirements([...words,ret],w => w === add);
  assert.equal(classify(add).integerOnly,true);
  assert.equal(classify().integerOnly,false);
  assert.equal(classify(add,0).integerOnly,false);
  assert.equal(classify(add,0x80630004).integerMemory,true);
  assert.equal(classify(add,0x84630004).integerMemory,false); // update
  assert.equal(classify(0x7c002c2e).memory,true); // lfsx
  assert.equal(classify(0x10000000).shortPaired,true);
  const stores = [0x93abfff4,0x93cbfff8,0x93ebfffc];
  assert.equal(classify(...stores).registerTail,true);
  assert.equal(classify(...stores.map(w => w-0x10000000)).registerTail,true);
  for (const delta of [1,65536,0x200000,0x10000000])
    assert.equal(classify(...stores.with(1,stores[1]-delta)).registerTail,false);
  assert.throws(() => leafRequirements([add],() => true));
});

test('additional sample requires a verified returning entry and excludes native round trips', () => {
  const site = {kind:'direct',pc:16,target:68,lr:20,local:true,invoked:100_000};
  const a = {entries:[16,20],lengths:[1,1],ops:[[16,0x48000035],[20,0x4e800020]],sites:[site]};
  const b = {entries:[64,68],lengths:[1,1],ops:[[64,0x48000004],[68,0x4e800020]],sites:[]};
  assert.deepEqual(additionalTrips([a,b],[]),[{from:0,to:1,site}]);
  assert.deepEqual(additionalTrips([a,b],[{site}]),[]);
  for (const diff of [{target:64},{target:20},{lr:24},{kind:'indirect'},{local:false},{invoked:99_999}])
    assert.deepEqual(additionalTrips([{...a,sites:[{...site,...diff}]},b],[]),[]);
  assert.deepEqual(additionalTrips([a,{...b,ops:null}],[]),[]);
});

test('offline paired replay checks the entire control and both link kinds', () => {
  const pad = [128,128,128,128,0];
  const code = Uint8Array.of(0,16,...pad,4,64,11,18,...pad,11);
  const linked = code.with(2,129).with(11,132);
  const target = {index:6,name:'sample',entries:[16],wasmBytes:code.length};
  const relocs = [{kind:'import',offset:2,name:'fp'},{kind:'hint',offset:7,likely:false},
    {kind:'dispatch',offset:11}];
  function verify(bytes = linked, sites = relocs) {
    const module = {inner:4,imports:['read_u32','fp','region_chain'],names:new Map([[6,'sample']]),
      bodies:new Map([[6,{code:bytes,hints:new Map([[7,false]])}]])};
    return checkLinkedBody(module,target,{entries:[16],code,relocs:sites});
  }
  verify();
  for (const i of [1,2,3,7,10,11,16]) assert.throws(() => verify(linked.with(i,linked[i]^1)));
  for (const sites of [[...relocs,relocs[1]],relocs.slice(0,2),relocs.with(0,{...relocs[0],name:'missing'}),
    relocs.with(1,{...relocs[1],likely:true}),relocs.with(2,{kind:'jump',offset:11})])
    assert.throws(() => verify(linked,sites));
  assert.equal(code[2],128);
  assert.equal(code[11],128);
});

test('copy records match the exact local, memory slot and direction including r31', () => {
  const code = Uint8Array.of(0,...load,32,0,40,2,20,33,8,...publish,11);
  const words = Uint32Array.of(mask+1,mask+1,16,1);
  assert.deepEqual([...copyRecords(code,words)],[
    [1,{mask:mask+1,load:true,end:16}],[16,{mask:1,load:false,end:23}]
  ]);
  for (const i of [1,4,5,6,8,12,15,17,19,20,21,22])
    assert.throws(() => copyRecords(code.with(i,code[i]^1),words));
  for (const broken of [words.with(1,0),words.with(0,1),words.with(0,mask),words.with(2,9),
    words.with(3,2),words.subarray(0,3),words.subarray(0,0)])
    assert.throws(() => copyRecords(code,broken));
  assert.throws(() => copyRecords(code.slice(0,-2),words));
});

test('only label entry and top-level publication adjacent to the return charge count', () => {
  // One label. Include an identical charge in a helper arm. Only the
  // final top-level publication may supply a register across the call.
  const head = [0,2,64,3,64,2,64,2,64,11];
  const marker = [33,57,26,11];
  const tail = [32,57,33,56,32,58,65,1,107,34,58,65,0,76,13,2,65,1,33,63,12,1];
  const nested = [4,64,...publish,...tail,11];
  const prefix = [...head,...load,...nested,4,64,...marker];
  const code = Uint8Array.of(...prefix,...publish,...tail,11,11,11,11);
  const scan = c => copyRecords(c,Uint32Array.of(mask+head.length,mask,head.length+load.length+2,1,prefix.length,1));
  function examine(bytes) {
    const bodies = new Map([[5,{code:bytes,hints:new Map()}]]);
    return ownerCopies({imports:[],bodies},5,scan)[0];
  }
  const result = examine(code);
  assert.equal(result.loaded,mask);
  assert.equal(result.exit.mask,1);
  assert.equal(result.exit.returned,true);
  assert.equal(examine(code.with(prefix.length+publish.length+7,0)).exit,null);
  assert.equal(examine(code.with(prefix.length+publish.length+15,1)).exit,null);
});

test('accepts only the observed local target and direct or FP-gated continuation', () => {
  const caller = {entries:[16,24],lengths:[2,2],ops:[[16,0x38600001],[20,0x4800002d],[24,0x38a40002],[28,0x4e800020]]};
  const callee = {entries:[64],lengths:[2],ops:[[64,0x38830001],[68,0x4e800020]]};
  const site = {pc:16,target:64,lr:24};
  const branches = [[32,64],[69],[13,0],[65,0],[33,63],[12,2]];
  function run(tail,index=6) {
    const ops = [{op:16,arg:6,at:9},...tail.map(([op,arg]) => ({op,arg})),{op:11}];
    return matchCopies(caller,callee,site,[
      {ops,loaded:0,exit:{mask:8,direct:true,end:7},calls:[{target:6,tail:true},{target:6,tail:false}]},
      {loaded:16}
    ],[{loaded:8,exit:{mask:16,returned:true}}],index);
  }
  const expected = {args:1,results:1,usedArgs:1,usedResults:1,restored:0,through:0,complete:true,words:[2,2,2]};
  assert.deepEqual(run([[12,0]]),expected);
  assert.deepEqual(run(branches),expected);
  for (const bad of [[[12,1]],branches.with(2,[13,1]),branches.with(0,[32,63]),branches.with(5,[12,1])])
    assert.equal(run(bad),null);
  assert.equal(run(branches,7),null);
});
