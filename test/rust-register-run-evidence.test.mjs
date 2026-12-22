// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {registerRunEvidence} from './rust-regions/register-run-evidence.mjs';

const digest = '1'.repeat(64), joined = '2'.repeat(64), other = '3'.repeat(64);
const scalar = [17,0,20,1,18,0,17,0], lanes = [18,2,4,0,17,0,3,0];

function fixture() {
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:2000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:1900,outputBytes:1700};
  const regions = {entries:20,compiled:3,modules:3,total:3,refused:0,deferred:0,codeBytes:2900,bytes:3300};
  const config = {combined:true,weighted:{proof,plan,planDigest:digest,regions,batch},
    evidence:{...audit,tables},outputTables:tables};
  const check = registerRunEvidence({config});
  return (id,edit = () => {}) => {
    const probe = id === 'P' || id === 'H', separate = id === 'A';
    const mode = {P:'scalarProbe',H:'lanesProbe',A:'separate',B:'joint',C:'scalar',D:'lanes'}[id];
    const changed = {P:4,H:4,A:0,B:0,C:4,D:4}[id];
    const simd = id === 'H' || id === 'D';
    const modules = separate ? 3 : 2, markers = probe ? 38*changed : 0, added = (simd ? 180 : 200)*changed;
    const codeBytes = (separate ? 2900 : 2480)+added+markers+4*changed+(probe ? 1 : 0);
    const placement = {applied:true,plan,proof:{...proof,...(probe && {tables})},
      batch,...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,modules,total:modules,compiled:modules,codeBytes,bytes:codeBytes+400,registerSetupMs:3,
      placement,planDigest:separate ? digest : joined,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},
      registerRun:{mode,source:digest,emission:separate ? null : simd ? other : joined,added,markers,changed}};
    const runs = id === 'P' ? scalar : lanes;
    const row = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:modules,mapped:20}},
      ...(probe && {rustRuns:runs,rustHits:runs.reduce((a,b) => a+b,0)})});
    const trial = {id,pass:probe ? 0 : 1};
    edit(row.preparation.prepared,row,trial);
    return check(trial,row);
  };
}

function grow(p,row,n) {
  p.codeBytes += n;
  p.bytes += n;
  row.guest.regions.bytes += n;
}

test('joint control can follow both edits, only marked probes expose counts',() => {
  const run = fixture();
  assert.deepEqual(run('P'),scalar);
  assert.deepEqual(run('H'),lanes);
  for (const id of 'DCBAABCD') assert.equal(run(id),undefined);
  assert.throws(() => run('P'));
  assert.throws(() => run('H'));
});

test('bind both probes to the cumulative proof, lowerer, selected sources and actual admissions',() => {
  const run = fixture();
  assert.throws(() => run('H'));
  assert.throws(() => run('A'));
  for (const edit of [
    p => p.planDigest = digest,p => p.placement.audit.net++,p => p.placement.proof.digest = joined,
    p => p.placement.batch.digest = joined,p => p.placement.outputTables.fres++,
    p => p.registerRun.source = 'bad',p => p.registerRun.emission = null,p => p.registerSetupMs = -1,
    p => p.registerRun.markers = 0,p => p.registerRun.changed++,p => p.registerRun.extra = 0,
    (_,r) => r.rustHits++,(_,r) => r.rustRuns.pop(),(_,r) => r.rustRuns[4]++,
    (_,r) => { r.rustRuns[2] += r.rustRuns[0]; r.rustRuns[0] = 0; },
    (_,r) => { r.rustRuns[3] += r.rustRuns[2]; r.rustRuns[2] = 0; },
    (_,r) => r.rustGather = {},(_,r,t) => t.pass++
  ]) assert.throws(() => run('P',edit));
  run('P');
  assert.throws(() => run('D'));
  for (const edit of [
    p => p.registerRun.changed = 2,p => p.registerRun.source = other,p => p.registerRun.emission = joined,
    p => p.planDigest = other,p => p.placement.proof.tables.digest = joined,p => p.placement.batch.inputBytes++,
    (_,r) => { r.rustRuns[1] += r.rustRuns[0]; r.rustRuns[0] = 0; },
    (_,r) => { r.rustRuns[4] = 0; r.rustRuns[6] += lanes[4]; },
    (_,r) => { r.rustRuns[0]++; r.rustRuns[3]--; },
    (_,r) => { r.rustRuns[0] += 0.5; r.rustRuns[1] -= 0.5; },
    (_,r) => { r.rustRuns[0] = 2**53; r.rustHits = r.rustRuns.reduce((a,b) => a+b); }
  ]) assert.throws(() => run('H',edit));
  run('H');
});

test('freeze both controls and reject unexpected code, queue or diagnostic changes',() => {
  const run = fixture();
  run('P');
  run('H');
  for (const edit of [
    p => p.registerRun.emission = joined,p => p.registerRun.added++,p => p.planDigest = joined,
    p => p.total--,p => p.compiled--,p => p.modules--,(p,r) => grow(p,r,1)
  ]) assert.throws(() => run('A',edit));
  run('A');
  assert.throws(() => run('B',(p,r) => grow(p,r,2)));
  run('B');
  for (const edit of [
    p => p.registerRun.mode = 'lanes',p => p.registerRun.source = other,p => p.registerRun.emission = other,
    p => p.registerRun.markers++,p => p.planDigest = other,p => p.regionCompiler.mask++,
    p => p.placement.applied = false,p => p.placement.proof.digest = other,p => p.placement.audit = {},
    p => p.placement.batch.inputBytes++,p => p.placement.plan.moved++,p => p.placement.outputTables = {},
    p => p.gather = {},p => p.dispatchExit = {},p => p.stale++,p => p.bytes++,p => p.entries++,
    (_,r) => r.rustRuns = [],(_,r) => r.guest.regions.installed++,(_,r) => r.guest.regions.bytes++,
    (p,r) => { p.registerRun.added++; grow(p,r,1); },
    (p,r) => grow(p,r,-1),(p,r) => grow(p,r,2)
  ]) assert.throws(() => run('C',edit));
  run('C');
  assert.throws(() => run('D',p => p.registerRun.emission = joined));
  run('D');
  assert.throws(() => run('D',(p,r) => grow(p,r,1)));
  assert.throws(() => run('B',(p,r) => grow(p,r,-1)));
});
