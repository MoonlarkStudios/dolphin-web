// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {groupPlan} from './rust-regions/call-groups.js';
import {leafCompiler} from './rust-regions/leaf-region.js';
import {parentCompiler} from './rust-regions/parent-region.js';

const caller = 0x80001000, leaf = 0x80002000;
const digest = ops => createHash('sha256').update(JSON.stringify(ops)).digest('hex');
const member = entry => ({entry,ranges:[[entry,entry+64]],hash:'1'.repeat(16),sha256:'2'.repeat(64)});
const image = {id:1,functions:[caller,leaf,leaf+256,leaf+512].map(member)};
const recipe = '3'.repeat(64);
const edges = [{block:0,target:1}];

test('fixed placement observes the same complete owners in planner order, including peer groups', async () => {
  for (const triple of [false,true]) {
    const owners = (triple ? [[1,1],[3,4],[4,2]] : [[1,1],[1]]).map((lengths,i) => {
      const entry = image.functions[i].entry;
      const entries = lengths.length === 1 ? [entry] : [entry,entry+4*lengths[0]];
      return {entry,entries,lengths,digest:recipe};
    });
    const make = () => groupPlan({owners,recipe,edges},true,false,!triple,triple ? {triple} : undefined,true);
    const groups = [[1,3,0,2]], plan = make();
    const before = structuredClone(groups);
    plan.group(image,groups);
    const original = groups[0].map(i => image.functions[i]);
    plan.confirm(original,original);
    assert.deepEqual(groups,before);
    assert.equal((await plan.report()).placed,true);
    const split = [[0,2],[1,3]];
    assert.throws(() => make().group(image,split),/Split/);
    assert.deepEqual(split,[[0,2],[1,3]]);
    assert.throws(() => make().group(image,[[1,0,1,2]]),/member/);
    assert.throws(() => plan.confirm(original.slice(1),original.slice(1)),/placement/);
    assert.throws(() => plan.confirm(original,original.toReversed()),/ownership/);
    assert.throws(() => plan.confirm(original.toReversed(),original.toReversed()),/order/);
  }
});

test('fixed grouping is limited to the matching control and insertion arms', () => {
  for (const [compiler,pass,control] of [
    [parentCompiler,'parentOriginal',true],[parentCompiler,'parentJoint',true],
    [parentCompiler,'parentLive',false],[parentCompiler,'parentFrame',false],
    [leafCompiler,'leafOriginal',true],[leafCompiler,'leafJoint',false]
  ]) assert.throws(() => compiler(null,null,null,null,pass,control,{placed:true}),/experiment/);
});

// The real installed oracle exercises Rust code generation. Publish the
// same site here so a changed header can force only the lowered scan to
// refuse, independently of the batch optimizer's current cost model.
function scanner(t,{refuse = false,corrupt = false} = {}) {
  const calls = [];
  t.mock.method(WebAssembly,'Instance',function(module,{census}) {
    const memory = new WebAssembly.Memory({initial:1});
    const out = new Uint32Array(memory.buffer,512);
    return {exports:{memory,
      return_leaf_v1(length) {
        census.read(8,length);
        out.set([leaf,1]);
        census.sites(512,1);
        return 1;
      },
      transfer_ranges_v1(length) {
        census.read(8,length);
        out.set([64,caller,102,2,119,0,0,0,0,0,0,0,0,88,0,121]);
        census.sites(512,8);
        return 1;
      },
      return_inline_v1(length,pc,target,next) {
        census.read(8,length);
        calls.push(length);
        assert.deepEqual([pc,target,next],[caller,leaf,caller+4]);
        if (length === 230 && refuse) return 0;
        out.set([length === 240 ? 119 : corrupt ? 110 : 109,66,22,56,44,63]);
        new Uint8Array(memory.buffer,536).set([
          32,56,65,128,192,128,128,120,70,32,0,45,0,245,5,65,2,113,69,113,4,64,
          65,132,160,128,128,120,34,56,33,57,32,58,65,1,107,34,58,65,0,76,4,64,
          12,5,11,32,0,40,2,160,145,5,4,64,65,1,33,63,12,3,11,12,1,11
        ]);
        census.sites(512,12);
        return 1;
      }
    }};
  });
  return calls;
}

function fixture(control = false) {
  const primary = new WeakMap(), owners = [];
  const bodies = [caller,leaf].map((entry,i) => {
    const entries = i ? [entry] : [entry,entry+4];
    const ops = entries.map((pc,j) => [pc,i || j ? 0x4e800020 : 0x4e800421]);
    owners.push({entry,entries,lengths:entries.map(() => 1),digest:digest(ops)});
    const packet = new Uint32Array(8+17*entries.length);
    packet[3] = 0x48270000;
    for (const [j,[pc,op]] of ops.entries())
      packet.set([pc,pc+4,1,i || j ? 4 : 0,1,pc,op,1,0x942,0xffffffff],8+17*j);
    const code = new Uint8Array(240);
    code.set([32,0,45,0,245,5,65,2,113,4,64,65,1,15,11,32,0,40,2,0,33,56,
      32,0,40,2,0,33,57,32,0,40,2,240,5,33,58],19);
    code.set([32,57,33,56,32,58,65,1,107,34,58,65,0,76,13,3,32,56,65,132,
      160,128,128,120,70,13,0,65,0,33,63,12,2,11],88);
    code.set([32,0,18,128,128,128,128,0,11,11],205);
    const relocs = [{kind:'dispatch',offset:208},{kind:'hint',offset:102,likely:false}];
    const fragment = {entry,entries,code,relocs,layout:0x225b3795,heapBases:[256,512]};
    primary.set(code,{entry,hash:member(entry).hash,end:entry+64,compile:() => ({fragment,packet})});
    return fragment;
  });
  const compiler = leafCompiler(null,null,{}, {recipe,owners,edges},
    control ? 'leafJoint' : 'leafInline',control,{placed:true});
  compiler.group(image,[[1,2,0],[3]]);
  const [input,callee] = bodies;
  const peer = {...input,entry:leaf+256,entries:[leaf+256]};
  const original = [callee,peer,input];
  const out = {...input,code:new Uint8Array(230),relocs:input.relocs.map(r => ({...r,offset:r.offset-10}))};
  out.code.set(input.code.subarray(0,70));
  out.code.set(input.code.subarray(80),70);
  const lowered = [callee,peer,out];
  return {compiler,original,input,out,lowered,prepare:() => compiler.prepare(original,primary,true,lowered)};
}

test('control leaves the final group intact and never emits an inline body', async t => {
  const calls = scanner(t);
  const {compiler,prepare,input,lowered} = fixture(true);
  const before = structuredClone(lowered);
  prepare();
  assert.equal(compiler.take(input),null);
  assert.deepEqual(lowered,before);
  assert.deepEqual(calls,[]);
  assert.equal((await compiler.report()).placed,true);
});

for (const refuse of [false,true]) test('insertion uses lowered offsets '+(refuse ? 'after refusal' : 'after rescan'),async t => {
  const calls = scanner(t,{refuse});
  const {compiler,prepare,input,out,lowered} = fixture();
  const before = structuredClone(lowered);
  prepare();
  assert.equal(compiler.take(lowered[0]),null);
  const {fragment,edits:[edit]} = compiler.take(input);
  assert.deepEqual([edit.start,edit.end],[109,109]);
  assert.deepEqual(fragment.relocs.map(r => r.offset),[264,92]);
  assert.deepEqual(fragment.code.subarray(0,109),out.code.subarray(0,109));
  assert.deepEqual(fragment.code.subarray(175),out.code.subarray(109));
  assert.deepEqual(lowered,before);
  assert.deepEqual(calls,[240,230]);
  assert.equal((await compiler.report()).placed,true);
});

test('reject split owners, changed frames, metadata, anchors and stale output', t => {
  scanner(t,{refuse:true});
  for (const change of [
    f => f.lowered.pop(), f => f.lowered.reverse(), f => f.out.entries = f.out.entries.slice(),
    f => ++f.out.code[55], f => ++f.out.code[94], f => ++f.out.code[110], f => ++f.out.code[170],
    f => f.out.relocs[1].likely = true, f => ++f.out.relocs[1].offset,
    f => { for (const body of [f.input,f.out]) body.relocs.push({...body.relocs[1]}); }
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.prepare);
  }
  for (const change of [f => ++f.out.code[70],f => f.out.relocs.pop()]) {
    const f = fixture();
    f.prepare();
    change(f);
    assert.throws(() => f.compiler.take(f.input),/owner/);
  }
});

test('a successful rescan cannot contradict the relocated exit', t => {
  scanner(t,{corrupt:true});
  assert.throws(fixture().prepare,/exit/);
});
