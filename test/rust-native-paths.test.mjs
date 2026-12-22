// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {partitionNative,pathCoverage} from './desktop/machine/native-paths.mjs';
import {inlineDecisions} from './desktop/machine/path-inlining.mjs';

const a = 0x80000000, b = a+0x100, unknown = b+0x100;
const head = [[a,0x38630001],[a+4,0x80830000],[a+8,0x4e800420]];
const suffix = head.slice(1);
const next = [[b,0x38a50004],[b+4,0x4e800020]];

function body(...blocks) {
  return {entries:blocks.map(block => block[0][0]),lengths:blocks.map(block => block.length),
    ops:blocks.flat()};
}

function path(...blocks) {
  return {pc:blocks[0][0][0],ops:structuredClone(blocks.flat())};
}

function fixture() {
  return [body(head,suffix),{entries:[unknown],ops:null},body(next)];
}

test('an overlapping public suffix is a separate path only at its own entry', () => {
  const partition = partitionNative(fixture());
  assert.deepEqual(partition(path(head)),[{id:0,ordinal:0,start:0,length:3}]);
  assert.deepEqual(partition(path(suffix)),[{id:0,ordinal:1,start:0,length:2}]);
  assert.equal(partition(path(head.slice(2))),null);
  assert.equal(partition(path(head.slice(0,1),next)),null);
});

test('preserves every occurrence across owners, including repeated alternate entries', () => {
  const partition = partitionNative(fixture());
  assert.deepEqual(partition(path(head,next,suffix,next,suffix)),[
    {id:0,ordinal:0,start:0,length:3},
    {id:2,ordinal:0,start:3,length:2},
    {id:0,ordinal:1,start:5,length:2},
    {id:2,ordinal:0,start:7,length:2},
    {id:0,ordinal:1,start:9,length:2}
  ]);
});

test('obeys analyzer cuts even when consecutive guest PCs have no gap', () => {
  const partition = partitionNative([body(head.slice(0,1),suffix)]);
  assert.deepEqual(partition(path(head)),[
    {id:0,ordinal:0,start:0,length:1},
    {id:0,ordinal:1,start:1,length:2}
  ]);
});

test('rejects a changed word or PC at any position and reordered instructions', () => {
  const partition = partitionNative(fixture());
  const native = path(head,next,suffix);
  for (const [i] of native.ops.entries()) {
    const word = structuredClone(native), address = structuredClone(native);
    word.ops[i][1]++;
    address.ops[i][0] += 4;
    assert.equal(partition(word),null);
    assert.equal(partition(address),null);
  }
  assert.equal(partition({...native,pc:b}),null);
  assert.equal(partition(path([head[0],head[2],head[1]],next)),null);
});

test('never credits a partial path, a missing owner or an owner without source', () => {
  const partition = partitionNative(fixture());
  for (const pc of [unknown,unknown+4]) {
    const opaque = [[pc,0x60000000]];
    assert.equal(partition(path(opaque)),null);
    assert.equal(partition(path(head,opaque,next)),null);
    assert.equal(partition(path(head,next,opaque)),null);
  }
  assert.equal(partition(path(head.slice(0,2))),null);
  assert.equal(partition(path(head,next.slice(0,1))),null);
  assert.equal(partition(path(next,suffix.slice(0,1))),null);
});

test('rejects duplicate public entries at setup even when instructions agree', () => {
  assert.throws(() => partitionNative([body(head,head)]));
  assert.throws(() => partitionNative([...fixture(),body(suffix)]));
  assert.throws(() => partitionNative([...fixture(),{entries:[b],ops:null}]));
});

test('attribute decisions by caller block, exact ordinal, call kind and target',() => {
  const block = {}, other = {};
  const calls = [{block,target:0,tail:false},{block,target:5,tail:true},{block,target:5,tail:false},
    {block:other,target:5,tail:true},{block:other,target:5,tail:false}];
  const cap = {site:1,target:5,tail:true}, normal = {site:4,target:5,tail:false};
  const decision = inlineDecisions(calls,[cap,normal]);
  assert.deepEqual(decision(block,5),{capInline:true,normalInline:false});
  assert.deepEqual(decision(other,5),{capInline:false,normalInline:true});
  assert.throws(() => decision(block,5,true));
  assert.throws(() => decision(other,4));
  for (const change of [{site:12},{site:0},{target:1},{tail:false}])
    assert.throws(() => inlineDecisions(calls,[{...cap,...change}]));
  const changed = calls.with(1,calls[2]).with(2,calls[1]);
  assert.deepEqual(inlineDecisions(changed,[{...cap,tail:false}])(block,5,true),
    {capInline:false,normalInline:true});
  const split = calls.with(2,{block,target:7,tail:false});
  const chosen = inlineDecisions(split,[{site:2,target:7,tail:false}]);
  assert.deepEqual(chosen(block,5,false,7),{capInline:false,normalInline:true});
  assert.throws(() => chosen(block,5));
  assert.throws(() => chosen(block,7,false,5));
  assert.throws(() => chosen(block,5,false,8));
  assert.throws(() => inlineDecisions(split,[{site:2,target:5,tail:false}]));
});

function combined(edit = () => {}) {
  const call = [[a,0x48000101]];
  const literal = [[b,0x3c608001],[b+4,0x8063fffc],[b+8,0x4e800020]];
  const again = [[a+4,0x4e800020]];
  const site = {pc:a,kind:'direct',target:b,invoked:100000,capped:0,local:true,chained:0,refused:0,
    nested:90000,resumed:99000,propagated:1000,redispatched:3000,mismatched:0};
  edit(literal,site,again);
  const bodies = [{...body(call,again),sites:[site]},{...body(literal),sites:[]}];
  const block = (samples,...ops) => ({...path(...ops),near:{samples},far:{samples:0}});
  const blocks = [block(5,call,literal),block(7,call,literal,again),block(3,literal),
    block(2,call,literal.slice(0,1))];
  return pathCoverage(bodies,blocks,[{id:0,ms:4},{id:1,ms:2}],100,[{id:1,ordinal:0}]);
}

test('distinct JIT64 paths share one measured browser site and one cost per owner',() => {
  const {groups,boundaries,frequent,roundTrip,literal,targets} = combined();
  assert.deepEqual(groups.crossing,{blocks:2,ticks:12,sampled:2,percent:6});
  assert.deepEqual(groups.unmatched,{blocks:1,ticks:2});
  assert.deepEqual(groups.single,{blocks:1,ticks:3,sampled:1,percent:2});
  assert.deepEqual(boundaries,{call:2,blr:1,adjacent:0,other:0});
  assert.equal(frequent.invoked,100000);
  assert.equal(frequent.redispatched,3000);
  assert.equal(frequent.propagated,1000);
  assert.deepEqual(frequent,roundTrip);
  assert.deepEqual(literal,roundTrip);
  assert.deepEqual(targets[0].map(t => t.starts),[[1],[1],[0]]);
});

test('a native continuation cannot supply missing browser executions or prove a resume',() => {
  const noResume = combined((_,s) => Object.assign(s,{resumed:0,propagated:100000,redispatched:0}));
  assert.equal(noResume.roundTrip.sites,1);
  assert.equal(noResume.roundTrip.resumed,0);
  const cold = combined((_,s) => Object.assign(s,{invoked:0,resumed:0,nested:0,propagated:0,redispatched:0}));
  assert.equal(cold.all.sites,1);
  assert.equal(cold.reached.sites,0);
  assert.equal(cold.roundTrip.sites,0);
  assert.equal(combined((_,s,next) => next[0][0]+=4).roundTrip.sites,0);
  assert.throws(() => combined((_,s) => s.target+=4),/path evidence/);
});

test('require an aligned cached literal, same nonzero register and unconditional return',() => {
  for (const [index,word] of [[0,0x3c628001],[0,0x3c608000],[0,0x3c60c001],[0,0x3c608181],
    [1,0x8063fffd],[1,0x8064fffc],[1,0x8083fffc],[1,0x8463fffc],[2,0x4d820020]]) {
    const result = combined(ops => ops[index][1] = word);
    assert.equal(result.literal.sites,0);
  }
  assert.equal(combined(ops => {
    ops[0][1] = 0x3c008001;
    ops[1][1] = 0x8000fffc;
  }).literal.sites,0);
});
