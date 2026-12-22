// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {groupPlan} from './rust-regions/call-groups.js';
import {leafCompiler} from './rust-regions/leaf-region.js';

const caller = 0x80001000, leaf = 0x80002000;
const digest = ops => createHash('sha256').update(JSON.stringify(ops)).digest('hex');
const key = {layout:0x225b3795,compilerVersion:0x72c00025,codegenMask:0x48270000,heapBases:[256,512]};
const frame = [32,0,45,0,245,5,65,2,113,4,64,65,1,15,11,32,0,40,2,0,33,56,32,0,40,2,0,33,57,32,0,40,2,240,5,33,58];

function fixture() {
  const hash = '1'.repeat(16);
  const words = [[0x4e800421,0x4e800021,0x4e800020],[0x4e800020,0x60000000]];
  const owners = [], members = [];
  const jobs = [caller,leaf].map((entry,i) => {
    const entries = i ? [entry] : [entry,entry+4,entry+8];
    const ops = entries.map((pc,j) => [pc,words[i][j]]);
    owners.push({entry,entries:entries.slice(),lengths:entries.map(() => 1),digest:digest(ops)});
    const ranges = [[entry,entry+4*words[i].length]];
    members.push({entry,ranges,hash,sha256:'3'.repeat(64)});
    const packet = new Uint32Array(8+entries.length*17);
    packet.set([0x31414e41,packet.length,entry,key.codegenMask,key.layout,0x11111111,0x11111111,entries.length]);
    for (const [j,[pc,op]] of ops.entries()) packet.set([pc,pc+4,1,op === 0x4e800020 ? 4 : 0,1,
      pc,op,1,0x942,0xffffffff],8+17*j);
    const code = new Uint8Array(172);
    code.set(frame,19);
    code.set([65,0,33,63,12,3,11],76);
    code.set([65,0,33,63,12,2,11],116);
    code.set([32,0,18,128,128,128,128,0,11,11],137);
    const relocs = [{kind:'dispatch',offset:140}];
    if (!i) for (const offset of [60,100,100]) {
      code[offset] = 13;
      relocs.push({kind:'hint',offset,likely:false});
    }
    const fragment = {entry,entries,code,relocs,layout:key.layout,heapBases:key.heapBases.slice()};
    return {entry,packet,fragment,ranges,hash};
  });
  const config = {owners,edges:[1,0].map(block => ({block,target:1})),recipe:'a'.repeat(64)};
  const image = {id:'fixture',functions:[...members,{entry:leaf+256}]};
  const host = {identity:() => key, regionHash:() => hash, readWords:at => words[at === leaf ? 1 : 0]};
  return {config,image,jobs,host,words};
}

test('only the leaf moves, even with a full caller group, and all inventory receipts agree', async () => {
  const {config,image} = fixture();
  const callerGroup = [0];
  for (let i = 1; i < 100; ++i) callerGroup.push(image.functions.push({entry:leaf+256+4*i})-1);
  const original = [[1,2],callerGroup];
  const groups = structuredClone(original);
  const a = groupPlan(config,false,false,true), b = groupPlan(config,true,false,true);
  a.group(image,groups);
  assert.deepEqual(groups,original);
  b.group(image,groups);
  assert.deepEqual(groups,[[2],[...callerGroup,1]]);
  assert.deepEqual(await a.report(),{...await b.report(),grouped:false});
});

test('both controls require distinct modules, a surviving donor and a forward continuation', () => {
  const {config,image} = fixture();
  for (const grouped of [true,false]) {
    for (const units of [[[0,1],[2]],[[0,2],[1]],[[0,2],[1,2]]]) {
      const original = structuredClone(units);
      assert.throws(() => groupPlan(config,grouped,false,true).group(image,units));
      assert.deepEqual(units,original);
    }
    for (const change of [c => c.owners[1].lengths[0]++, c => c.edges[1].block = 2,
      c => c.edges[0].originalLocal = true, c => c.edges[1].block = 1, c => c.edges[1].target = 0]) {
      const bad = structuredClone(config);
      change(bad);
      assert.throws(() => groupPlan(bad,grouped,false,true));
    }
  }
});

// Emulate only the census read/publication protocol. The linked oracle
// exercises the real Rust matcher and the executable Wasm independently.
function scanner(t, corrupt = () => {}) {
  t.mock.method(WebAssembly,'Instance',function(module,{census}) {
    const memory = new WebAssembly.Memory({initial:1});
    const header = new Uint32Array(memory.buffer,256,6);
    return {exports:{memory,
      return_leaf_v1(length) {
        census.read(8,length);
        header.set([leaf,1]);
        census.sites(256,1);
        return 1;
      },
      return_inline_v1(length,pc,target,next) {
        census.read(8,length);
        assert.equal(target,leaf);
        assert.equal(next,pc+4);
        const depth = pc === caller ? 3 : 2;
        const bytes = [32,56,65,128,192,128,128,120,70,32,0,45,0,245,5,65,2,113,69,113,4,64,
          65,128+(next&127),160,128,128,120,34,56,33,57,32,58,65,1,107,34,58,65,0,76,4,64,
          12,depth+3,11,32,0,40,2,160,145,5,4,64,65,1,33,63,12,depth+1,11,12,1,11];
        header.set([depth === 3 ? 80 : 120,66,22,56,44,63]);
        const packed = new Uint8Array(memory.buffer,280,72);
        packed.set(bytes);
        corrupt(header,packed);
        census.sites(256,12);
        return 1;
      }
    }};
  });
}

function bind({config,image,jobs,host,words},pass = 'leafInline') {
  const compiler = leafCompiler(null,null,host,config,pass,pass !== 'leafInline');
  compiler.group(image,[[0],[1,2]]);
  const primary = new WeakMap();
  const fragments = jobs.map((job,i) => {
    const {entry,fragment,hash,ranges} = job;
    const compile = compiler.bind(job,words[i]);
    primary.set(fragment.code,{compile,entry,hash,end:ranges[0][1]});
    return {...fragment,entries:fragment.entries.slice()};
  });
  return {compiler,primary,fragments};
}

test('two independently verified insertions keep the original bytes and duplicate hints', async t => {
  let calls = 0;
  scanner(t,() => ++calls);
  for (const pass of ['leafOriginal','leafJoint','leafInline']) {
    const {compiler,primary,fragments} = bind(fixture(),pass);
    const before = structuredClone(fragments);
    const grouped = pass !== 'leafOriginal';
    for (const unit of grouped ? [fragments] : fragments.map(f => [f])) compiler.prepare(unit,primary,true);
    const result = compiler.take(fragments[0]);
    assert.equal(compiler.take(fragments[1]),null);
    if (pass !== 'leafInline') {
      assert.equal(result,null);
      assert.equal(calls,0);
    } else {
      assert.equal(calls,2);
      const {fragment,edits} = result;
      assert.deepEqual(edits.map(e => [e.pc,e.start,e.end]),[[caller,80,80],[caller+4,120,120]]);
      assert.deepEqual(fragment.relocs.map(r => r.offset),[272,60,166,166]);
      const original = Array.from(fragment.code);
      for (const edit of edits.toReversed()) original.splice(edit.start+(edit === edits[1] ? 66 : 0),66);
      assert.deepEqual(original,Array.from(before[0].code));
    }
    assert.deepEqual(fragments,before);
    const report = await compiler.report();
    assert.deepEqual([report.edges,report.local,report.grouped],[2,grouped ? 2 : 0,grouped]);
  }
});

test('reject stale primary drafts, partial claims, aliases and detached owners', t => {
  scanner(t);
  for (const change of [
    (f,p) => p.get(f[0].code).end -= 4, (f,p) => p.get(f[1].code).hash = '2'.repeat(16),
    f => f[0].entries.pop(), f => f[0].code = f[0].code.slice(),
    f => f.push({...f[1],entry:leaf+256}), f => f.pop(), f => f.shift()
  ]) {
    const {compiler,fragments,primary} = bind(fixture());
    change(fragments,primary);
    assert.throws(() => compiler.prepare(fragments,primary,true));
  }
  const {compiler,fragments,primary} = bind(fixture());
  assert.throws(() => compiler.prepare(fragments,primary,false));
});

test('late source and owner changes invalidate the exact insertion job', async t => {
  scanner(t);
  for (const change of [
    f => f.words[1][1]++, f => f.jobs[0].fragment.code[19]++, f => f.jobs[1].fragment.heapBases[1]++,
    f => f.jobs[0].packet[16]++, f => f.jobs[0].fragment.relocs[0].offset--,
    f => f.jobs[0].ranges[0][1] -= 4
  ]) {
    const f = fixture(), {compiler,primary,fragments} = bind(f);
    compiler.prepare(fragments,primary,true);
    change(f);
    assert.throws(() => compiler.take(fragments[0]));
    await assert.rejects(compiler.report());
  }
});

test('wrong transfer, frame, ownership, and digest fail closed', async t => {
  scanner(t);
  for (const change of [
    f => f.words[1][0] = f.jobs[1].packet[14] = 0x4e800021,
    f => f.words[0][0] = f.jobs[0].packet[14] = 0x4e800420,
    f => f.jobs[0].packet[16] |= 1, f => f.jobs[1].packet[10]++,
    f => f.jobs[0].fragment.code[23]++, f => f.jobs[0].resume = true,
    f => f.jobs[1].fragment.relocs[0].offset--,
    f => f.jobs[1].fragment.relocs.push({kind:'import',name:'x',offset:80}),
    f => f.jobs[0].fragment.relocs.push({kind:'import',name:'x',offset:78})
  ]) {
    const f = fixture();
    change(f);
    const {compiler,primary,fragments} = bind(f);
    assert.throws(() => compiler.prepare(fragments,primary,true));
  }
  const f = fixture();
  f.config.owners[0].digest = '0'.repeat(64);
  const {compiler,primary,fragments} = bind(f);
  compiler.prepare(fragments,primary,true);
  compiler.take(fragments[0]);
  await assert.rejects(compiler.report(),/source/);
});

test('bad padding, publication size, branch depths and target constants abort', t => {
  let mutate;
  scanner(t,(header,bytes) => mutate(header,bytes));
  for (const change of [
    h => h[0]++, h => h[1]--, h => h[3]++, (h,b) => b[71] = 1,
    (h,b) => b[4]++, (h,b) => b[45]++, (h,b) => b[63]++
  ]) {
    mutate = change;
    const {compiler,primary,fragments} = bind(fixture());
    assert.throws(() => compiler.prepare(fragments,primary,true));
  }
});
