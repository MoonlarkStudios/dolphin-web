// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {dispatchForPlayer,placementPair,startDispatch,verifyMounted} from './qualification/romd/placement-input.mjs';

function fixture(mode) {
  const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const baselineIdentity = hash('baseline'), identity = hash('rust'), worker = hash('worker');
  const recipe = [[4,0],[16,28]];
  const expected = {roster:hash('roster'),sources:hash('sources'),recipe:hash(recipe),
    candidate:hash('candidate'),sites:3,skipped:1,local:1,external:1,modules:2};
  const plan = {digest:hash('plan')}, planDigest = hash('queue');
  const proof = {digest:hash('original'),entries:6,claimed:4}, batch = {digest:hash('batch'),fragments:4};
  const tables = {digest:proof.digest,fres:0,frsqrte:0};
  const outputTables = {...tables,digest:batch.digest};
  const audit = {continuations:0};
  const totals = {modules:2,entries:6,total:2,compiled:2,refused:0,deferred:0,codeBytes:820,bytes:900};
  const weighted = {plan,planDigest,proof,batch,regions:totals};
  const placement = {combined:true,apply:true,worker,weighted,outputTables,evidence:{...audit,tables},
    pairDigest:placementPair(baselineIdentity,identity,worker),baselineIdentity,exit:{mode,recipe,expected}};
  const request = {placement,variant:'rust',identity,assembly:'inline',level:'performance',worker};
  const added = {control:0,timing:40,verify:140}[mode];
  const observed = {plan,planDigest,proof:{...proof,tables},batch,outputTables,audit,applied:true,
    exit:{...expected,mode,added}};
  const regions = {...totals,codeBytes:820+added,bytes:900+added,declined:0,invalid:0,stale:0};
  return {request,observed:structuredClone(observed),regions};
}

test('only the selected mode and PC pairs go to the applied inline Rust player',() => {
  assert.equal(dispatchForPlayer({variant:'release'}),undefined);
  for (const mode of ['control','verify','timing']) {
    const {request,observed,regions} = fixture(mode);
    const {placement} = request;
    assert.deepEqual(dispatchForPlayer(request),{mode,recipe:placement.exit.recipe});
    const before = {...regions};
    const receipt = verifyMounted(placement,observed,regions);
    assert.deepEqual(receipt.exit,observed.exit);
    assert.equal(receipt.baselineIdentity,placement.baselineIdentity);
    assert.deepEqual(regions,before);
    assert.equal(typeof receipt.exit.recipe,'string');
  }
  for (const edit of [
    r => r.variant = 'baseline',r => r.assembly = 'worker',r => r.seed = true,
    r => r.placement.apply = false,r => r.placement.combined = false,
    r => r.placement.baselineIdentity = r.identity,r => r.placement.worker = r.identity,
    r => r.placement.exit.mode = 'train',r => r.placement.exit.recipe.reverse(),
    r => r.placement.exit.recipe[0][1]++,r => r.placement.exit.recipe[0][0]++
  ]) {
    const {request} = fixture('verify');
    edit(request);
    assert.throws(() => dispatchForPlayer(request));
  }
});

test('the engineering receipt binds each arm independently of installed size growth',() => {
  for (const edit of [
    o => delete o.exit,o => o.exit.mode = 'control',o => o.exit.modules++,
    o => o.exit.visits = 1,o => o.exit.added = 0,o => o.exit.added++,
    o => o.exit.local++,o => o.exit.sites++,o => o.exit.roster = o.exit.recipe,
    o => o.exit.sources = o.exit.recipe,o => o.exit.candidate = o.exit.recipe,
    o => o.batch.digest = o.exit.recipe,o => o.audit.continuations++,
    (_,r) => r.stale++,(_,r) => r.codeBytes++,(_,r) => r.bytes++
  ]) {
    const {request,observed,regions} = fixture('timing');
    edit(observed,regions);
    assert.throws(() => verifyMounted(request.placement,observed,regions));
  }
  const {request,observed,regions} = fixture('control');
  delete request.placement.exit;
  delete request.placement.baselineIdentity;
  assert.throws(() => verifyMounted(request.placement,observed,regions));
  delete observed.exit;
  assert.ok(verifyMounted(request.placement,observed,regions).combined);
});

async function windowPair(edit = () => {}) {
  const stats = {active:true,direct:true,epoch:2,appliedEpoch:2};
  const core = {presentation:{stats},_GetLastLoadedCheckpointGeneration:() => 1};
  const first = [[4,100,0,90,0,0,10],[16,2,0,2,0,0,0]];
  const last = [[4,107,0,95,0,0,12],[16,3,0,3,0,0,0]];
  const data = [first,last];
  const window = {EJS_emulator:{started:true,Module:core},dispatchStudy:{stableSnapshot:async () => data.shift()}};
  const document = {hidden:false};
  // Playwright serializes this function without its module scope.
  const open = Function('window','document','return ('+startDispatch.toString()+')')(window,document);
  const close = await open({sources:[4,16],epoch:2});
  edit(last,core,stats,document);
  return close();
}

test('verification subtracts pre-roll, retains only aggregate deltas and rejects stale counters',async () => {
  assert.deepEqual(await windowPair(),{visits:8,hits:6});
  for (const edit of [
    r => r.pop(),r => r.reverse(),r => r[0][1]++,r => r[0][2]++,r => r[0][4]++,r => r[0][5]++,
    r => r[0] = [4,105,0,96,0,0,9],r => r[1] = [16,1,0,1,0,0,0],
    r => {
      r[0] = [4,Number.MAX_SAFE_INTEGER,0,Number.MAX_SAFE_INTEGER-10,0,0,10];
      r[1] = [16,200,0,200,0,0,0];
    },
    r => { r[0] = [4,107,0,90,0,0,17]; r[1] = [16,2,0,2,0,0,0]; },
    (_,core) => core._GetLastLoadedCheckpointGeneration = () => 2,
    (_,core,stats) => stats.appliedEpoch++,(_,core,stats,doc) => doc.hidden = true
  ]) await assert.rejects(windowPair(edit));
});
