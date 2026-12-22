// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkpointSamples,returnExposure,returnSites} from './rust-regions/private-return-replay.mjs';
import {verifyInsertions} from './rust-regions/private-return-link.mjs';
import {localCalls,verifyPacket} from './rust-regions/replay-source.mjs';

const site = {kind:'direct',local:true,pc:4,lr:8,target:32,invoked:200_000,
  resumed:198_001,mismatched:1000,propagated:999,redispatched:1};
const from = {name:'r00000004_f00000004',entries:[4,8],ops:[[4,1],[8,2]],sites:[site]};
const to = {name:'r00000004_f00000020',entries:[32],ops:[[32,0x4e800020]],sites:[]};

test('the return screen excludes redispatch, caps, snapshot drift and cross-module calls',() => {
  const screen = (change,callee = to) => returnSites([{...from,sites:[{...site,...change}]},callee]);
  assert.deepEqual(screen({capped:12}),{unbalanced:0,sites:[
    {caller:0,callee:1,pc:4,hits:198_000,eligible:true}]});
  for (const change of [{redispatched:2},{local:false},{kind:'indirect'},
    {invoked:99_999,resumed:99_999,propagated:0,mismatched:0,redispatched:0}])
    assert.deepEqual(screen(change),{unbalanced:0,sites:[]});
  for (const change of [{invoked:200_001},{redispatched:198_002}])
    assert.deepEqual(screen(change),{unbalanced:1,sites:[]});
  for (const change of [{pc:28},{target:44},{propagated:-1},{resumed:NaN}])
    assert.throws(() => screen(change));
  for (const callee of [{...to,entries:[4,32]},{...to,name:'r00000020_f00000020'}])
    assert.throws(() => screen({},callee));
  for (const callee of [{...to,ops:null},{...to,ops:[[32,1]]},{...to,entries:[32,36]}])
    assert.equal(screen({},callee).sites[0].eligible,false);
  assert.equal(screen({lr:12}).sites[0].eligible,false);
});

test('one sampled function can be both caller and callee and is counted once',() => {
  const sites = [{caller:0,callee:1,hits:13},{caller:1,callee:2,hits:5},{caller:0,callee:1,hits:7}];
  assert.deepEqual(returnExposure(sites,new Map([[0,3.2],[1,2.4]])),
    {sites:3,resumes:25,owners:3,sampledOwners:2,ownerPercent:5.6});
});

test('linked private return checks preserve every original byte and rebase hints through both edits',() => {
  const original = {code:Uint8Array.of(0,4,64,11,13,1,11),hints:new Map([[1,false],[4,true]])};
  const changed = {code:Uint8Array.of(0,1,1,4,64,11,1,13,1,11),hints:new Map([[3,false],[7,true]])};
  const edits = [[1,Uint8Array.of(1,1)],[4,Uint8Array.of(1)]];
  verifyInsertions(original,changed,edits);
  for (let i=0;i<changed.code.length;i++) {
    const code = changed.code.with(i,changed.code[i]^1);
    assert.throws(() => verifyInsertions(original,{...changed,code},edits));
  }
  for (const hints of [new Map(),new Map([[1,false],[7,true]]),new Map([[3,false],[7,false]])])
    assert.throws(() => verifyInsertions(original,{...changed,hints},edits));
  for (const wrong of [[...edits].reverse(),[edits[0],edits[0]],[[7,Uint8Array.of(1)]]])
    assert.throws(() => verifyInsertions(original,changed,wrong));
});

test('the checkpoint anchor has eight contiguous words and preserves every sample',() => {
  const body = (entry,n) => ({entry,ops:Array.from({length:n},(_,i) => [entry+i*4,i])});
  const small = body(4,8), large = body(128,9), hole = body(200,15);
  hole.ops.splice(2,1);
  const list = [small,hole,large,{entry:8,ops:null}];
  const before = structuredClone(list);
  assert.deepEqual(checkpointSamples(list),[large,small,hole,list[3]]);
  assert.deepEqual(list,before);
  assert.throws(() => checkpointSamples([hole,body(4,7)]),/anchor/);
});

test('local calls resolve secondary labels, wide padded indices and the public exit stub',() => {
  const index = 130, entry = 32;
  const b = {...to,bytes:4,entries:[entry,36]};
  const module = {inner:128,bodies:new Map([[127,{}],[128,{}],[129,{}],[index,{code:Uint8Array.of(0,65,0,11)}]]),
    names:new Map([[index,b.name]]),entries:b.entries};
  const zero = [128,128,128,128,0];
  const f = {code:Uint8Array.of(16,...zero,18,...zero,11),
    relocs:[{kind:'call',offset:1,targetPc:36},{kind:'jump',offset:7,targetPc:44}]};
  const before = structuredClone(f);
  const result = localCalls(module,[b],b,f);
  assert.deepEqual([...result.code],[16,130,129,128,128,0,18,129,129,128,128,0,11]);
  assert.deepEqual(result.relocs,[]);
  assert.deepEqual(f,before);
  for (const position of [0,1,5,6,7,11])
    assert.throws(() => localCalls(module,[b],b,{...f,code:f.code.with(position,3)}));
  assert.throws(() => localCalls(module,[{...b,entries:[32]}],b,f));
});

test('replayed packets retain block boundaries, ordered source and all occurrences',() => {
  const b = {...from,lengths:[1,1]};
  const packet = new Uint32Array(42);
  packet[7] = 2;
  packet.set([4,0,0,0,1,4,1],8);
  packet.set([8,0,0,0,1,8,2],25);
  verifyPacket(packet,b);
  for (const i of [7,8,12,13,14,25,29,30,31])
    assert.throws(() => verifyPacket(packet.with(i,3),b));
  assert.throws(() => verifyPacket(packet.slice(0,-1),b));
});
