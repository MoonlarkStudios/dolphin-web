// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {memoryCosts} from './desktop/machine/memory-costs.mjs';
import {nativeCoverage, parentRows} from './desktop/machine/parent-code.mjs';

test('helper CPU partitions use whole thread time and exclude FIFO updates from integer writes', () => {
  function row(memoryHelpers) {
    const memory = memoryHelpers.reduce((sum,c) => sum+c.ms,0);
    return {all:{cpuMs:100,cpuProfile:{samples:40,memoryHelpers,
      estimatedMs:{memory,regionControl:7,chain:5}}}};
  }
  const cells = [
    {entry:'WriteU8',leaf:'WriteU8',ms:2,samples:2},
    {entry:'WriteU32',leaf:'mmuWriteHardware',ms:3,samples:4},
    {entry:'WriteU32',leaf:'gatherUpdate',ms:4,samples:8},
    {entry:'WriteU16',leaf:'mmuMemcheck',ms:1,samples:1},
    {entry:'unattributed',leaf:'mmuWrite',ms:3,samples:4},
    {entry:'WriteU8',leaf:'mmuTranslate',ms:2,samples:1}
  ];
  const thread = {...row(cells),periods:[row(cells.slice(0,3)),row(cells.slice(3))]};
  assert.deepEqual(memoryCosts(thread),
    {all:15,region:12,gather:4,WriteU8:2,WriteU16:1,WriteU32:3,remainder:5});
  for (const change of [
    t => t.periods.pop(), t => t.all.cpuProfile.samples = 2,
    t => t.all.cpuProfile.memoryHelpers.push({...cells[0]}),
    t => t.periods[1].all.cpuProfile.memoryHelpers[0] = {...cells[3],samples:2},
    t => t.all.cpuProfile.estimatedMs.memory++
  ]) {
    const other = structuredClone(thread);
    change(other);
    assert.throws(() => memoryCosts(other));
  }
});

test('parent code distinguishes a missing sample from a changed or unverified body', () => {
  const retained = [100,200,300].map((entry,i) => ({entry,entries:[entry],ops:[[entry,1]],
    name:'member'+i,index:i+4,wasmBytes:50,digest:'a'.repeat(64),...(i===0 && {direct:true})}));
  const owners = retained.map(({entry,entries,ops}) => ({entry,entries,lengths:[1],
    digest:createHash('sha256').update(JSON.stringify(ops)).digest('hex')}));
  const rows = [{body:retained[0],browser:7}];
  const result = parentRows(owners,retained,rows,'L');
  assert.deepEqual(result.map(r => r.named),[7,null,null]);
  for (const change of [
    r => r[0].index++, r => r[0].wasmBytes++, r => delete r[0].direct,
    r => r[1].digest = 'b'.repeat(64), r => r[2].entries = [301],
    r => r[2].ops[0][1]++, r => r[2].direct = true
  ]) {
    const other = structuredClone(retained);
    change(other);
    assert.throws(() => parentRows(owners,other,rows,'L'));
  }
  assert.throws(() => parentRows(owners,retained,[...rows,...rows],'L'));
  assert.throws(() => parentRows(owners,retained,rows,'M'));
});

test('limit native costs to complete unambiguous code and distinguish joined blocks', () => {
  const owner = {entry:100,entries:[100,104],lengths:[1,1]};
  const ops = [[100,1],[104,2]];
  const block = ops => ({pc:ops[0][0],ops,near:{samples:5,bytes:'90'},far:{samples:1,bytes:''}});
  const a = block([ops[0]]), b = block([ops[1]]);
  const coverage = blocks => nativeCoverage(owner,{entry:100,ops},blocks,2);
  const complete = coverage([a,b]);
  assert.equal(complete.matched,2);
  assert.equal(complete.named,24);
  assert.equal(complete.joined,false);
  assert.equal(coverage([a,a,b]).named,12);
  assert.equal(coverage([a,a,b]).extra,2);
  assert.equal(coverage([block(ops)]).joined,true);
  assert.equal(coverage([block([[100,2]])]).named,null);
});
