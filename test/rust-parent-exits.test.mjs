// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {blockPass} from './rust-regions/live-blocks.js';
import {parentExitSites} from './rust-regions/parent-region.js';
import {checkParentReplay, parentOutcomes} from './rust-regions/parent-exit-study.mjs';

test('marks only the two taken exit branches and the final direct branch', () => {
  const pc = 0x80001000, entries = [pc,pc+32,pc+8];
  const leave = [32,78,34,56,33,57,32,65,34,58,65,0,76,13,5,32,56,65,136,160,128,128,120,
    71,13,3,12,2,11];
  const bytes = Uint8Array.from([0,0,0,0,...leave]);
  const start = 60, end = start+bytes.length;
  const code = new Uint8Array(end+3);
  code.set(bytes,start);
  code.set([12,3,11],end);
  const edits = [{pc,start,bytes,markers:[1,2,3,bytes.length]}];
  const result = {fragment:{code,entries},edits};
  const copy = structuredClone(result);
  assert.deepEqual(parentExitSites(result,128),[
    {offset:end-16,address:160,edge:true},
    {offset:end-5,address:168,edge:true},
    {offset:end-3,address:176}
  ]);
  assert.deepEqual(result,copy);
  for (let i = end-leave.length; i < code.length; ++i)
    assert.throws(() => parentExitSites({fragment:{entries,code:code.with(i,code[i]^1)},edits},128));
  for (const ptr of [0,1,129,0xffffffd0]) assert.throws(() => parentExitSites(result,ptr));
  assert.throws(() => parentExitSites({...result,edits:edits.concat(edits)},128));
});

test('parent outcomes are never added to timing or another compiler', () => {
  for (const [mode,pass] of [['timing','parentInline'],['control','parentTriple'],['hits','parentLive']])
    assert.throws(() => blockPass(null,null,{mode,pass,callCompiler:true,parentExitSites}),/isolated/);
});

test('one invocation can cross the snapshot, a missing or double-counted exit fails', () => {
  const row = {rustHits:104,rustCall:{hot:100,second:46,continuation:100,fallback:4},
    rustParentExits:{budget:4,mismatch:2,direct:94}};
  assert.deepEqual(parentOutcomes(row),{...row.rustCall,...row.rustParentExits});
  for (const direct of [93,95]) assert.equal(parentOutcomes({...row,
    rustParentExits:{...row.rustParentExits,direct}}).direct,direct);
  for (const change of [{direct:96},{direct:92},{mismatch:-1},{direct:94.5},{extra:1}])
    assert.throws(() => parentOutcomes({...row,rustParentExits:{...row.rustParentExits,...change}}));
  assert.throws(() => parentOutcomes({...row,rustHits:103}));
  assert.throws(() => parentOutcomes({...row,rustParentExits:undefined}));
  const p = {codeBytes:1000,bytes:1200,planDigest:'a',rust:{digest:'b'}};
  const q = {browser:'fixture',preparation:{prepared:p}};
  const replay = changes => checkParentReplay(q,{...row,browser:q.browser,
    preparation:{prepared:{...p,codeBytes:1070,bytes:1270,...changes}}});
  assert.deepEqual(replay(),parentOutcomes(row));
  for (const change of [{codeBytes:1038,bytes:1238},{bytes:1271},{planDigest:'c'},
    {rust:{digest:'d'}},{chainStub:{}}]) assert.throws(() => replay(change));
});
