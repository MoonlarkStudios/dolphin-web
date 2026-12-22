// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkEstimateRelocations} from './rust-regions/linked-tables.mjs';
import {contiguousSource as scalarSource} from './rust-regions/replay-source.mjs';
import {scalarSelection} from './rust-regions/scalar-replay.mjs';

const entry = 0x80000000;

test('scalar replay reconstructs in address order and checks repeated suffixes',() => {
  const ops = [[entry,0],[entry+8,2],[entry+4,1],[entry+8,2]];
  assert.deepEqual(scalarSource({entry,ops}),[0,1,2]);
  for (const bad of [[],ops.slice(0,2),ops.with(3,[entry+8,3]),ops.with(0,[entry-4,0]),
    ops.with(0,[entry,0x1_0000_0000]),ops.with(0,[entry+1,0]),ops.with(0,[entry+1024,0]),
    Array(257).fill([entry,0])]) assert.throws(() => scalarSource({entry,ops:bad}));
  assert.throws(() => scalarSource({entry:0x817ffffc,ops:[[0x817ffffc,0],[0x81800000,1]]}));
});

test('a retained sibling can identify one owner for several independent entry edits',() => {
  const body = {id:1,name:'r00000001_f80000000',entries:[entry,entry+4],ops:Array(256)};
  const peer = {...body,id:2,name:'r00000001_f80000020',digest:'a'.repeat(64)};
  const missing = {...body,id:3,name:'r00000002_f80000030'};
  const large = {...body,id:4,name:'r00000001_f80000040',ops:Array(257)};
  const item = (id,ordinal) => ({row:{id,ordinal}});
  const items = [item(1,0),item(1,1)], absent = item(3,0), over = item(4,0);
  const sample = [body,peer,missing,large];
  const selected = scalarSelection(sample,[...items,absent,over]);
  assert.deepEqual(selected,{pending:[{target:{...body,digest:peer.digest},items}],
    overLimit:[over],unretained:[absent]});
  assert.equal(body.digest,undefined);
  assert.throws(() => scalarSelection([...sample,{...peer,id:5,digest:'b'.repeat(64)}],items));
  for (const bad of [item(1,2),item(1,-1),item(7,0)]) assert.throws(() => scalarSelection(sample,[bad]));
});

test('cross-link replay requires exact bytes outside the audited estimate table operands',async () => {
  const code = Uint8Array.of(0x20,2,0x41,11,0x76,0x41,3,0x74,0x41,16,0x6a,0x21,3,
    0x20,3,0x28,2,0,0x20,3,0x28,2,4,0x20,2,0x41,255,15,0x71,0x6c,11);
  const changed = code.with(9,32);
  let reads = 0;
  const invalid = () => { ++reads; return new Uint8Array(512); };
  const check = retained => checkEstimateRelocations({code,retained},invalid,invalid);
  assert.deepEqual(await check(code.slice()),{fres:0,frsqrte:0});
  for (const at of [1,11,16,24,30])
    await assert.rejects(check(changed.with(at,changed[at]^1)),/linked estimate/);
  assert.equal(reads,0);
  await assert.rejects(check(changed),/placement table/);
  assert.equal(reads,1);
  assert.deepEqual([code[9],changed[9]],[16,32]);
});
