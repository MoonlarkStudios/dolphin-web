// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {dispatchEvidence,selectDispatch} from './rust-regions/dispatch-evidence.mjs';

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const empty = hash([]);
const recipe = [[4,0],[8,44]];
const train = [
  [4,100000,0,90000,16,9000,1000],
  [8,100001,32,10000,44,90001,0],
  [12,110000,44,96000,48,10000,4000],
  [16,99999,44,99999,48,0,0],
  [20,0,56,0,60,0,0]
];
const verify = [[4,300,0,290,0,0,10],[8,0,0,0,0,0,0]];

test('prediction selects the dominant slot at the inclusive visit and fraction thresholds',() => {
  assert.deepEqual(selectDispatch(train),recipe);
  assert.deepEqual(selectDispatch([[0,100001,16,0,0,90000,10001]]),[]);
  assert.deepEqual(selectDispatch([[0,100001,16,0,0,90001,10000]]),[[0,0]]);
  assert.deepEqual(selectDispatch([[4,100000,0xffff_ffff,90000,0,10000,0]]),[[4,0xffff_ffff]]);
});

test('reject ambiguous, unsorted, inconsistent and unsafe probe counts',() => {
  const tooBig = 2**53, max = Number.MAX_SAFE_INTEGER;
  for (const rows of [
    null,[null],[[]],[[...train[0],0]],[train[1],train[0]],[train[0],train[0]],
    [[4,100000,16,90000,16,10000,0]],[[4,100000,16,90000,20,0,9999]],
    [[4,max,16,max,20,0,0],[8,1,20,1,24,0,0]],
    [[4,tooBig,16,tooBig,20,0,0]]
  ]) assert.throws(() => selectDispatch(rows),/dispatch/);
  for (let i=0;i<7;++i) {
    const row = [...train[0]];
    row[i] = [0,2,4].includes(i) ? 2**32 : -1;
    assert.throws(() => selectDispatch([row]),/dispatch/);
    row[i] = 1.5;
    assert.throws(() => selectDispatch([row]),/dispatch/);
  }
});

function fixture() {
  const digest = '1'.repeat(64);
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:2000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:1900,outputBytes:1700};
  const regions = {entries:20,compiled:2,modules:2,total:2,refused:0,deferred:0,codeBytes:2200,bytes:2400};
  const weighted = {proof,plan,planDigest:digest,regions,batch};
  const config = {combined:true,weighted,evidence:{...audit,tables},outputTables:tables};
  const check = dispatchEvidence({config});
  return (id,edit = () => {}) => {
    const probe = id === 'P' || id === 'H', active = id === 'C' || id === 'D';
    const mode = {P:'train',H:'verify',A:'control',B:'timing',C:'control',D:'timing'}[id];
    const added = {P:600,H:120,A:0,B:40,C:0,D:40}[id];
    const dispatchExit = {mode,modules:2,sites:5,skipped:6,added,roster:digest,
      sources:hash(train.map(r => r[0])),
      ...(id === 'P' ? {recipe:empty,candidate:empty,local:0,external:0} :
        {recipe:hash(recipe),candidate:digest,local:1,external:1})};
    const growth = active ? id === 'C' ? 401 : 400 : 0;
    const codeBytes = regions.codeBytes+growth+added;
    const placement = {applied:true,plan,proof:{...proof,...(probe && {tables})},
      batch,...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:codeBytes+200,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      dispatchExit,gather:{link:1,modules:2,mode:active ? 'timing' : 'control',
        added:growth,sites:17,helpers:4,bytes:codeBytes,digest}};
    const rows = id === 'P' ? train : verify;
    const result = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:2,mapped:20}},
      ...(probe && {rustHits:rows.reduce((s,r) => s+r[1],0),rustDispatch:rows})});
    const trial = {id,pass:probe ? 0 : 1};
    edit(result.preparation.prepared,result,trial);
    return check(trial,result);
  };
}

test('freeze the trained recipe through verification and both timing orders',() => {
  const run = fixture();
  assert.deepEqual(run('P'),{sites:5,visits:410000,predictions:2,covered:200001,hits:180001,local:0,external:0});
  assert.deepEqual(run('H'),{sites:2,visits:300,predictions:2,covered:300,hits:290,local:1,external:1});
  for (const id of 'DCBAABCD') assert.equal(run(id),undefined);
  assert.throws(() => run('P'));
  assert.throws(() => run('H'));
});

test('proof probes bind the sorted roster, recipe digest and independent marked hits',() => {
  const run = fixture();
  assert.throws(() => run('H'));
  assert.throws(() => run('A'));
  for (const edit of [
    p => p.dispatchExit.candidate = hash(recipe),p => p.dispatchExit.recipe = hash(recipe),
    p => p.dispatchExit.local++,p => p.dispatchExit.skipped--,
    p => p.placement.audit.net++,p => p.placement.outputTables.fres++,
    (_,r) => r.rustDispatch.pop(),(_,r) => r.rustHits++,(_,r) => r.rustDispatch.at(-1)[0] = 24,
    (_,r) => r.rustGather = {},(_,r,t) => t.pass++
  ]) assert.throws(() => run('P',edit));
  run('P');
  assert.throws(() => run('A'));
  for (const edit of [
    p => p.dispatchExit.recipe = hash([[4,16],[8,44]]),p => p.dispatchExit.candidate = empty,
    p => p.dispatchExit.local++,p => p.dispatchExit.roster = empty,
    p => p.placement.batch.inputBytes++,p => p.placement.proof.tables.digest = empty,
    (_,r) => r.rustDispatch.pop(),(_,r) => r.rustDispatch[1][0] = 12,
    (_,r) => r.rustDispatch[0][2]++,(_,r) => r.rustDispatch[0][4]++,
    (_,r) => r.rustDispatch[0] = [4,300,0,290,0,1,9],
    (_,r) => r.rustDispatch[0] = [4,300,0,0,0,0,300]
  ]) assert.throws(() => run('H',edit));
  run('H');
});

function changeSize(field,n) {
  return (p,r) => {
    p[field].added += n;
    p.codeBytes += n;
    p.bytes += n;
    p.gather.bytes += n;
    r.guest.regions.bytes += n;
  };
}

test('reject unmarked drift, even with self-consistent edited byte totals',() => {
  const run = fixture();
  run('P');
  run('H');
  run('B');
  run('C');
  for (const edit of [
    p => p.dispatchExit.mode = 'verify',p => p.dispatchExit.candidate = empty,
    p => p.dispatchExit.recipe = empty,p => p.dispatchExit.roster = empty,
    p => { p.dispatchExit.local++; p.dispatchExit.external--; },
    p => p.placement.proof.digest = empty,p => p.planDigest = empty,
    p => p.placement.applied = false,p => p.placement.batch.digest = empty,
    p => p.placement.audit = {},p => p.regionCompiler.mask++,p => p.chainStub = {},
    p => p.gather.link++,p => p.gather.sites++,p => p.gather.digest = empty,
    p => p.gather.mode = 'control',p => p.gather.bytes++,p => p.bytes++,p => p.modules++,
    (_,r) => r.guest.regions.bytes++,(_,r) => r.rustHits = 0,
    changeSize('dispatchExit',1),changeSize('gather',4)
  ]) assert.throws(() => run('D',edit));
  run('D');
  assert.throws(() => run('D',changeSize('gather',1)));
  assert.throws(() => run('A',changeSize('dispatchExit',1)));
});
