// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {schedule} from './qualification/run.mjs';
import {verifyMounted,labPlacement} from './qualification/romd/placement-input.mjs';
import {verifyAudit} from './rust-regions/placement-study.mjs';

test('placement reuses one local player and reverses only the grouping',() => {
  const arms = [false,true,true,false].map(apply => ({profile:'reference',variant:'baseline',apply}));
  assert.deepEqual(schedule('performance','placement',20),arms);
  assert.deepEqual(schedule('compatibility','placement',20,'reference','--no-motion'),
    arms.map(a => ({...a,motion:false})));
  for (const args of [['performance','placement',19],['smoke','placement',20],
    ['compatibility','placement',20],['release','placement',20],
    ['compatibility','placement',20,'reference','--compare-motion']])
    assert.throws(() => schedule(...args));
  assert.throws(() => labPlacement(null,'A'));
  assert.throws(() => labPlacement('x','A/B'));
});

test('only the two weighted rows use the inline worker in the combined study',() => {
  const arms = [false,true,true,false].map(apply => ({profile:'reference',variant:apply ? 'rust' : 'baseline',apply}));
  assert.deepEqual(schedule('performance','combined',20),arms);
  assert.deepEqual(schedule('compatibility','combined',20,'budget','--no-motion'),
    arms.map(arm => ({...arm,profile:'budget',motion:false})));
  for (const args of [['performance','combined',19],['smoke','combined',20],
    ['compatibility','combined',20],['release','combined',20],
    ['compatibility','combined',20,'reference','--compare-motion']])
    assert.throws(() => schedule(...args));
});

const plan = {digest:'a'.repeat(64),moved:7};
const proof = {digest:'b'.repeat(64),entries:35};
const regions = {modules:2,entries:35,total:2,compiled:2,refused:0,deferred:0,codeBytes:150,bytes:160};
const control = {plan,proof,applied:false,planDigest:'c'.repeat(64),regions};
const weighted = {...control,applied:true,planDigest:'d'.repeat(64)};
const tables = {fres:1,frsqrte:2,digest:'f'.repeat(64)};
const audit = {continuations:1,cpuUs:1,gained:300,lost:400,indirectGained:50,indirectLost:1,net:-51};

test('a verified mounted comparison cannot substitute a foreign queue, recipe or translation',() => {
  for (const apply of [false,true]) {
    const config = {control,weighted,apply,evidence:{...audit,tables},originalDigest:control.planDigest,profileDigest:'e'.repeat(64)};
    const observed = {...(apply ? weighted : control),proof:{...proof,tables},audit};
    const value = verifyMounted(config,observed,regions);
    assert.equal(value.originalDigest,control.planDigest);
    assert.deepEqual(value.audit,audit);
    for (const patch of [{applied:!apply},{proof:{}},{proof:{...proof,tables:{...tables,fres:3}}},{plan:{}},{planDigest:'x'},{audit:undefined}])
      assert.throws(() => verifyMounted(config,{...observed,...patch},regions));
    assert.throws(() => verifyMounted(config,observed,{...regions,bytes:170}),/installation/);
    assert.throws(() => verifyMounted(config,{...observed,batch:{}},regions),/unexpected lowering/);
  }
});

test('a second link can move verified constants but must preserve all lowered output and counters',() => {
  const batch = {digest:'2'.repeat(64),changed:3,stages:[{pass:'guards',changed:3}]};
  const outputTables = {...tables,fres:3,digest:'3'.repeat(64)};
  const pairDigest = '4'.repeat(64);
  const config = {combined:true,pairDigest,apply:true,control,weighted:{...weighted,batch},
    outputTables,evidence:{...audit,tables},originalDigest:control.planDigest,profileDigest:'e'.repeat(64)};
  const observed = {...weighted,proof:{...proof,tables},audit,batch:{...batch,digest:'5'.repeat(64)},outputTables};
  const result = verifyMounted(config,observed,regions);
  assert.equal(result.pairDigest,pairDigest);
  assert.deepEqual(result.outputTables,outputTables);
  assert.deepEqual(result.batch,observed.batch);
  for (const patch of [{outputTables:tables},{outputTables:{...outputTables,digest:proof.digest}},
    {batch:null},{batch:{...batch,changed:1}},{batch:{...batch,stages:[]}},
    {batch:{...batch,digest:'x'}},{outputTables:undefined}])
    assert.throws(() => verifyMounted(config,{...observed,...patch},regions),/lowering/);
  const none = {digest:batch.digest,fres:0,frsqrte:0};
  assert.throws(() => verifyMounted({...config,outputTables:none},{...observed,outputTables:none},regions),/lowering/);
  assert.ok(verifyMounted({...config,outputTables:none},{...observed,batch,outputTables:none},regions));
});

test('preparation replay verifies measured queues and accounts for displaced links in either sign',() => {
  const measured = {placement:weighted,planDigest:weighted.planDigest,modules:2,entries:35,
    total:2,compiled:2,deferred:0,codeBytes:150,bytes:160};
  const result = {...measured,placement:{...weighted,proof:{...proof,tables},audit}};
  assert.deepEqual(verifyAudit(measured,result),{...audit,tables});
  const batch = {digest:'2'.repeat(64)};
  const timing = {...measured,placement:{...weighted,batch}};
  const replay = outputTables => ({...result,placement:{...result.placement,batch,outputTables}});
  assert.deepEqual(verifyAudit(timing,replay(tables)),{...audit,tables});
  for (const invalid of [undefined,{}, {...tables,fres:0,frsqrte:0},{...tables,fres:-1}])
    assert.throws(() => verifyAudit(timing,replay(invalid)));
  assert.throws(() => verifyAudit(measured,{...result,placement:{...result.placement,outputTables:tables}}));
  for (const patch of [{modules:3},{bytes:170},{planDigest:control.planDigest},
    {placement:{...control,audit}},{placement:{...weighted,audit:{...audit,net:51}}}])
    assert.throws(() => verifyAudit(measured,{...result,...patch}));
});
