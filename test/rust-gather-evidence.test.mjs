// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gatherBins,gatherDifference,gatherNames,gatherSnapshot,stableGatherSnapshot} from './rust-regions/gather.js';
import {checkGatherCounts,gatherEvidence} from './rust-regions/gather-evidence.mjs';

function counts(n = 10) {
  return Object.fromEntries(gatherNames.map(name => [name,
    {calls:n,port:n,crossing:0,append:n-1,burst:1,other:0,selected:n-1,mismatch:0,stats:0}]));
}

test('an in-flight store finishing during the first snapshot cannot hide a port access',() => {
  const expected = counts();
  const bins = gatherNames.flatMap(name => gatherBins.map(key => expected[name][key]));
  let pending = true;
  const result = gatherSnapshot(i => {
    if (i === gatherBins.indexOf('port') && pending) {
      pending = false;
      return bins[i]-1;
    }
    return bins[i];
  });
  assert.deepEqual(result,expected);
  assert.throws(() => gatherSnapshot(i => bins[i]+Number(i === 0)),/Unstable/);
});

test('live sampling yields for a busy producer and rejects a permanently unfinished call',async () => {
  const expected = counts();
  const bins = gatherNames.flatMap(name => gatherBins.map(key => expected[name][key]));
  let yields = 0;
  const load = i => bins[i]+Number(i === 0 && yields < 2);
  const actual = await stableGatherSnapshot(load,async () => { ++yields; });
  assert.deepEqual(actual,expected);
  assert.equal(yields,2);
  yields = 0;
  await assert.rejects(stableGatherSnapshot(load,async () => {}),/Unstable/);
});

test('gather evidence conserves actual stores by width and rejects inconsistent outcomes',() => {
  const good = counts();
  assert.deepEqual(checkGatherCounts(good,30),good);
  assert.throws(() => checkGatherCounts(good,29));
  for (const key of gatherBins) {
    const bad = counts();
    bad.write_u8[key]++;
    if (key === 'stats') bad.write_u8.stats++;
    assert.throws(() => checkGatherCounts(bad,30),/gather/);
  }
  assert.throws(() => checkGatherCounts(counts(1),3),/eligible/);
  assert.throws(() => gatherDifference(good,counts(9)));
  assert.equal(gatherDifference(good,counts(30)).write_u32.calls,20);
});

function fixture() {
  const digest = '0'.repeat(64);
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:2000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:1900,outputBytes:1700};
  const regions = {entries:20,compiled:2,modules:2,total:2,refused:0,deferred:0,codeBytes:2400,bytes:2600};
  const grouped = {proof,plan,planDigest:digest,regions};
  const weighted = {...grouped,batch,regions:{...regions,codeBytes:2200,bytes:2400}};
  const config = {combined:true,weighted,evidence:{...audit,tables},outputTables:tables};
  const check = gatherEvidence({config,grouped});
  return (id,edit = () => {}) => {
    const probe = 'PH'.includes(id), lowered = 'CDPH'.includes(id);
    const mode = {P:'probe',H:'hits',A:'control',B:'timing',C:'control',D:'timing'}[id];
    const added = probe ? 600 : mode === 'timing' ? 400 : 0;
    const codeBytes = (lowered ? weighted : grouped).regions.codeBytes+added;
    const placement = {applied:true,plan,proof:{...proof,...(probe && {tables})},
      ...(lowered && {batch}),...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:codeBytes+200,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      gather:{link:1,modules:2,mode,added,sites:17,helpers:4,bytes:codeBytes,digest}};
    const result = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:2,mapped:20}},
      ...(probe && {rustHits:30,rustGather:counts()})});
    edit(result.preparation.prepared,result);
    return check({id,pass:probe ? 0 : 1},result);
  };
}

test('gather comparisons require verified probes, matching placement, lowerings and exact growth',() => {
  const run = fixture();
  assert.deepEqual(run('P'),counts());
  assert.deepEqual(run('H'),counts());
  for (const id of 'ABCDDCBA') assert.equal(run(id),undefined);
  assert.throws(() => fixture()('A'));
  assert.throws(() => fixture()('H'));
  assert.throws(() => fixture()('P',p => ++p.placement.audit.net));
  for (const id of ['A','B']) {
    const first = fixture();
    first('P');
    first('H');
    assert.throws(() => first(id,p => ++p.gather.sites),/different helper targets/);
  }
  for (const edit of [
    p => p.gather.mode = 'hits', p => p.gather.link++, p => p.gather.sites++,
    p => p.gather.digest = '1'.repeat(64), p => p.bytes++, p => p.modules++,
    p => p.placement.batch.inputBytes++,p => p.placement.proof.entries++,
    p => p.placement.applied = false,p => p.regionCompiler.mask++,
    (_,r) => r.guest.regions.bytes++,(_,r) => r.rustGather = counts()
  ]) assert.throws(() => run('D',edit));
});
