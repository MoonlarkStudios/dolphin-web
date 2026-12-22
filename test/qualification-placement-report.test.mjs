// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accuracy,calibration,cpuPlan} from './qualification/hardware/settings.mjs';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {qualificationTable,reportFile} from './qualification/report.mjs';
import {coverage,loadedCheckpoint} from './qualification/romd/window.mjs';
import {placementPair} from './qualification/romd/placement-input.mjs';
import {comparePlacement,placementTable} from './qualification/placement.mjs';

function hardware() {
  const plan = cpuPlan('reference','8-11',id => [id,id+12].join(','));
  const samples = () => [999,1000,1001].map(iterations => ({iterations,ms:750}));
  const before = calibration(samples(),samples()), after = calibration(samples(),samples());
  const observed = () => ({polls:4,workerPolls:3,maxWorkerMs:500,affinityVerified:true,
    aggregateQuotas:[],unaccountedPercent:1,smtBusyPercent:2,contenderPercent:[]});
  return {...plan,method:'worker-wasm-v1',before,after,...accuracy(100,before,after),
    noQuota:true,contenders:0,contendersStopped:true,
    isolation:{affinityVerified:true,pressureObserved:null,lowResidual:true,lowSiblingActivity:true},
    observed:{before:observed(),run:observed(),after:observed()}};
}

const originalDigest = 'a'.repeat(64);
function records() {
  return [...'ABBA'].map((arm,position) => {
    const applied = arm === 'B', modules = applied ? 1 : 2;
    const cpuPerGuestSecond = [500,450,480,600][position];
    return {schemaVersion:1,suite:'60f2d392-e70a-45bb-ad3c-289021ab60bf',version:'4.2.3-12',
      identity:'b'.repeat(64),browser:'123.0.4.1',level:'performance',profile:'reference',
      variant:'baseline',position,seconds:30,diagnostics:false,motionEnabled:false,hardware:hardware(),
      placement:{applied,profileDigest:'c'.repeat(64),originalDigest,planDigest:applied ? 'd'.repeat(64) : originalDigest,
        tables:{digest:'b'.repeat(64),fres:1,frsqrte:2},
        audit:{continuations:0,gained:100,lost:40,indirectGained:2,indirectLost:1,net:61,cpuUs:99},
        plan:{digest:'e'.repeat(64),clusters:1,moved:2,gained:100,lost:40,indirectGained:2,indirectLost:1,cpuUs:99},
        proof:{digest:'f'.repeat(64),members:2,refused:0,claimed:3,entries:5,fragments:3,continuations:1,
          bytes:500,relocations:12}},
      regions:{modules,total:modules,compiled:modules,entries:5,refused:0,deferred:0,invalid:0,declined:0,stale:0,
        ms:applied ? 420 : 400,bytes:applied ? 2048 : 2060,codeBytes:applied ? 1900 : 1912},
      launchMs:1000,readyMs:1450,restoreMs:350,selectMs:1,startup:null,firstRestore:null,
      ack:{pausedAtAck:true,silentAtAck:true,epoch:2,appliedEpoch:2},restored:true,listenerActive:true,chainedDelta:4600,
      startTicks:1000,endTicks:1000+30*486000000,windows:[],clockIssue:null,
      cpuMs:30*cpuPerGuestSecond,cpuPerGuestSecond,
      report:{started:true,active:true,paused:false,visible:true,elapsedMs:30000,
        guest:{elapsedMs:30000,guestSeconds:30,speedPercent:100,xfbOutputs:900},
        regions:{ready:true,chained:5000,modules}}};
  });
}

function diagnostics(row) {
  const cadence = {frames:900,intervals:899,over50Ms:0,hz:30,firstMs:10,ageMs:0,
    p50Ms:33,p95Ms:35,p99Ms:37,p999Ms:40,maxMs:40};
  const audio = {running:true,valid:true,buffers:300,changes:0,clockMs:30000,uncoveredMs:3,worstGapMs:2};
  Object.assign(row,{level:'compatibility',diagnostics:true,startup:{audio:{...audio,uncoveredMs:15}},
    firstRestore:{audio:{...audio,uncoveredMs:7}}});
  delete row.startTicks;
  delete row.endTicks;
  Object.assign(row.report,{version:1,hidden:0,resets:0,fenceFailures:0,
    capabilities:{secureContext:true,crossOriginIsolated:true,sharedArrayBuffer:true,
      wasmSimd:true,wasmThreads:true,wasmSimdThreads:true,webgpu:true,jspi:true,
      webgl2:true,offscreen:true,presentation:true,audioSchedule:true,fence:true},
    raf:{...cadence},worker:{fresh:cadence,new:900,repeat:4,older:0,unknown:0,invalidFrames:0,dropped:3},
    motion:null,audio,memory:{wasmBytes:65536,jsBytes:4000,jsGrowth:-300},
    input:{keyDown:10,keyUp:10,pointerDown:0,pointerUp:0}});
  Object.assign(row.report.guest,{fences:2,inputSamples:2,inputChanges:1});
  row.report.regions.fallback = false;
}

function combined() {
  const rows = records();
  for (const row of rows) {
    const p = row.placement;
    p.combined = true;
    row.coverage = {prior:1,generation:2,loadedTicks:100,startGeneration:2,endGeneration:2,
      startEpoch:2,endEpoch:2,startDelayMs:0.25,endDelayMs:1};
    p.pairDigest = placementPair('b'.repeat(64),'4'.repeat(64),'5'.repeat(64));
    if (!p.applied) continue;
    const summary = {fragments:3,changed:2,refused:1,inputBytes:500,outputBytes:478};
    const stage = (pass,inputBytes,outputBytes,fields) => ({
      pass,inputBytes,outputBytes,fragments:3,changed:1,refused:2,removedLoads:0,foldedAdds:0,...fields
    });
    p.batch = {...summary,digest:'2'.repeat(64),stages:[
      stage('guards',500,495,{guards:1}),stage('registers',495,485,{removedLoads:1,foldedAdds:1}),
      stage('branches',485,479,{redirected:1}),stage('repeat',479,484,{carried:0,repeats:1}),
      stage('tables',484,478,{tables:6})
    ]};
    // The normalized table audit covers the lowered output independently.
    p.outputTables = {digest:'3'.repeat(64),fres:1,frsqrte:1};
    Object.assign(row,{identity:'4'.repeat(64),variant:'rust',worker:'5'.repeat(64),assembly:'inline',
      compiler:{compilerVersion:0x72c00025,codegenMask:0x48270000,layout:0x225b3795,...summary}});
  }
  return rows;
}

test('one report command checks the private rows and exposes only approved values',t => {
  const path = mkdtempSync(join(tmpdir(),'qualified-'));
  t.after(() => rmSync(path,{recursive:true,force:true}));
  const file = join(path,'private.json');
  for (const rows of [records(),combined()]) {
    writeFileSync(file,JSON.stringify(rows));
    assert.equal(reportFile([file]),placementTable(rows));
    assert.deepEqual(JSON.parse(reportFile(['--placement-json',file])),comparePlacement(rows));
  }
  writeFileSync(file,'private');
  assert.throws(() => reportFile(['--placement-json',file]),{message:'Invalid placement comparison file.'});
});

test('load and play clocks stay in the same acknowledged generation',() => {
  const view = generation => ({EJS_emulator:{Module:{
    _GetLastLoadedCheckpointGeneration:generation,_GetLastLoadedCoreTicksHigh:() => 1,
    _GetLastLoadedCoreTicksLow:() => -1
  }}});
  const loaded = loadedCheckpoint(view(() => 2));
  assert.deepEqual(loaded,{generation:2,ticks:2**33-1});
  let changed = 0;
  assert.equal(loadedCheckpoint(view(() => ++changed)),null);
  const ack = {epoch:4,appliedEpoch:4};
  const start = {...loaded,epoch:4}, end = {...start,ticks:start.ticks+486000000};
  const checked = (previous,final,receipt = ack) => coverage({generation:previous},loaded,receipt,start,final,1,2);
  assert.equal(checked(1,end).loadedTicks,loaded.ticks);
  for (const bad of [0,2,3]) assert.throws(() => checked(bad,end));
  for (const patch of [{generation:3},{epoch:3},{ticks:start.ticks}])
    assert.throws(() => checked(1,{...end,...patch}));
  assert.throws(() => checked(1,end,{...ack,appliedEpoch:3}));
});

test('the paired report measures guest overlap and CPU uncertainty without sharing checkpoint ticks',() => {
  const rows = combined();
  rows[1].startTicks += 48600000;
  rows[1].endTicks += 48600000;
  const {orders:[first,second]} = comparePlacement(rows);
  assert.equal(first.window.startDeltaMs,100);
  assert.equal(first.window.overlapMs,29900);
  assert.ok(first.window.overlapPercent < 100);
  assert.equal(second.window.overlapPercent,100);
  for (const o of [first,second])
    assert.ok(o.window.lowPercent < o.cpuChangePercent && o.window.highPercent > o.cpuChangePercent);
  assert.doesNotMatch(JSON.stringify(comparePlacement(rows)),/loadedTicks|generation/);
  for (const patch of [{loadedTicks:2},{startDelayMs:-1},{generation:0},{endDelayMs:50000},
    {prior:2},{startEpoch:0},{endEpoch:3},{startGeneration:1},{endGeneration:3}]) {
    const input = combined();
    Object.assign(input[3].coverage,patch);
    assert.throws(() => comparePlacement(input));
  }
});

test('ADDA uses the same paired scoring and reports only aggregate batch evidence', () => {
  const rows = combined(), report = comparePlacement(rows);
  assert.deepEqual(report.runs.map(r => r.arm),['A','D','D','A']);
  assert.deepEqual(report.orders.map(o => o.first),['A','D']);
  assert.equal(report.meanCpuChangePercent,comparePlacement(records()).meanCpuChangePercent);
  assert.deepEqual(report.batch,{fragments:3,changed:2,refused:1,inputBytes:500,outputBytes:478});
  const text = qualificationTable(rows);
  assert.match(text,/D weighted with the inline Rust batch/);
  assert.match(text,/D relative to A/);
  assert.doesNotMatch(text+JSON.stringify(report),/[a-f0-9]{64}|pairDigest|outputTables|B minus A/);
  rows.forEach(diagnostics);
  const quality = comparePlacement(rows);
  assert.equal(quality.scored,false);
  assert.equal(quality.runs[2].quality.freshP99Ms,37);
  assert.match(placementTable(rows),/Deltas are D minus A/);
});

test('ADDA requires a stable descriptor, distinct builds, original source and repeated Rust outputs', () => {
  for (const change of [
    r => delete r[0].placement.combined,
    r => r[2].placement.combined = false,
    r => r.forEach(x => delete x.placement.pairDigest),
    r => r.forEach(x => x.placement.pairDigest = 'invalid'),
    r => r[3].placement.pairDigest = '0'.repeat(64),
    r => r[3].identity = '0'.repeat(64),
    r => r.slice(1,3).forEach(x => x.identity = '0'.repeat(64)),
    r => r.slice(1,3).forEach(x => x.worker = '0'.repeat(64)),
    r => r.forEach(x => Object.assign(x.placement.tables,{fres:0,frsqrte:0})),
    r => r.slice(1,3).forEach(x => Object.assign(x.placement.outputTables,{fres:0,frsqrte:0})),
    r => r[2].identity = '0'.repeat(64),
    r => r.forEach(x => x.identity = r[0].identity),
    r => r[1].variant = 'baseline',
    r => r[1].assembly = 'worker',
    r => delete r[1].worker,
    r => r[1].worker = '0'.repeat(64),
    r => r[1].compiler.changed++,
    r => r[1].placement.proof.digest = '0'.repeat(64),
    r => r[1].placement.plan.gained++,
    r => r[1].placement.planDigest = originalDigest,
    r => r[0].placement.batch = r[1].placement.batch,
    r => r[3].placement.outputTables = null,
    r => delete r[2].placement.outputTables,
    r => r[2].placement.outputTables.digest = '0'.repeat(64),
    r => r[2].placement.outputTables.fres++,
    r => delete r[2].placement.batch,
    r => r[2].placement.batch.digest = '0'.repeat(64),
    r => r[2].placement.batch.stages[0].guards++
  ]) {
    const rows = combined();
    change(rows);
    assert.throws(() => comparePlacement(rows));
  }
  for (const index of [0,1]) {
    const rows = records();
    rows[index].placement.batch = combined()[1].placement.batch;
    assert.throws(() => comparePlacement(rows));
  }
});

test('identical invalid D receipts fail even when both orders agree', () => {
  for (const change of [
    r => r.compiler.layout++,
    r => r.compiler.compilerVersion++,
    r => r.compiler.codegenMask++,
    r => r.compiler.fragments++,
    r => r.placement.outputTables.frsqrte = -1,
    r => r.placement.outputTables.digest = 'invalid',
    r => r.placement.batch.digest = 'invalid',
    r => r.placement.batch.matched = 3,
    r => r.placement.batch.stages.pop(),
    r => r.placement.batch.stages.reverse(),
    r => r.placement.batch.stages[0].outputBytes--
  ]) {
    const rows = combined();
    rows.slice(1,3).forEach(change);
    assert.throws(() => comparePlacement(rows));
  }
  for (const change of [proof => proof.bytes--,proof => proof.bytes++,proof => proof.claimed--]) {
    const rows = combined();
    rows.forEach(r => change(r.placement.proof));
    assert.throws(() => comparePlacement(rows));
  }
  // Dropped fragments remain covered by the larger raw proof.
  const rows = combined();
  for (const {placement:{proof}} of rows) {
    ++proof.members;
    ++proof.fragments;
    proof.bytes += 10;
  }
  assert.equal(comparePlacement(rows).batch.fragments,3);
});

test('matches one baseline package with stable A and B installations, scoring each order separately', () => {
  const rows = records();
  const report = comparePlacement(rows);
  assert.equal(report.scored,true);
  assert.deepEqual(report.orders.map(r => Math.round(r.cpuChangePercent)),[-10,-20]);
  assert.deepEqual(report.orders.map(r => [r.first,r.prepMs,r.codeBytes]),[['A',20,-12],['B',20,-12]]);
  assert.equal(Math.round(report.meanCpuChangePercent),-15);
  assert.equal(qualificationTable(rows),placementTable(rows));
  assert.match(placementTable(rows),/Mean paired CPU change -15\.00%/);
  for (const row of rows) row.placement.audit.private = 'private';
  const text = JSON.stringify(comparePlacement(rows))+placementTable(rows);
  for (const value of [rows[0].suite,rows[0].browser,rows[0].identity,originalDigest,'private'])
    assert.ok(!text.includes(value));
  assert.doesNotMatch(text,/[a-f0-9]{64}/);
});

test('rejects changed identities, training, proof, admission, time, and incomplete or reordered runs', () => {
  for (const change of [
    r => r.pop(),
    r => r.reverse(),
    r => r[1].variant = 'rust',
    r => r[1].worker = 'e'.repeat(64),
    r => r[1].suite = r[1].suite.replace('60','80'),
    r => r[1].identity = 'a'.repeat(64),
    r => r[1].browser = '122.0.4.1',
    r => r[1].seconds = 21,
    r => r[1].listenerActive = false,
    r => r[1].placement.applied = false,
    r => r[1].placement.profileDigest = originalDigest,
    r => r[1].placement.planDigest = originalDigest,
    r => r[1].placement.planDigest = '0'.repeat(64),
    r => r[0].placement.planDigest = '0'.repeat(64),
    r => r[1].placement.plan.gained++,
    r => r[1].placement.proof.digest = originalDigest,
    r => r[0].placement.tables.fres++,
    r => r[1].placement.tables.digest = originalDigest,
    r => r.forEach(x => x.placement.audit.net++),
    r => r.forEach(x => x.placement.proof.refused++),
    r => r.forEach(x => x.placement.plan.lost = 101),
    r => r.forEach(x => x.placement.plan.clusters = 0),
    r => r[1].regions.entries++,
    r => r[1].regions.declined++,
    r => r[1].regions.bytes++,
    r => r[1].ack.silentAtAck = false,
    r => r[1].steering = {},
    r => r[1].chainedDelta = 0,
    r => r[1].endTicks++,
    r => r[1].report.guest.speedPercent++,
    r => r[1].report.hidden = 1,
    r => r[1].report.worker = {},
    r => r[1].cpuMs++,
    r => r[1].cpuMs = r[1].cpuPerGuestSecond = null,
    r => r[1].hardware.before.percent++
  ]) {
    const rows = records();
    change(rows);
    assert.throws(() => comparePlacement(rows));
  }
});

test('keeps isolation misses visible without publishing a performance score', () => {
  const rows = records(), h = rows[3].hardware;
  h.observed.run.unaccountedPercent = 10;
  h.isolation.lowResidual = false;
  const report = comparePlacement(rows);
  assert.equal(report.scored,false);
  assert.equal(report.meanCpuChangePercent,null);
  assert.equal(report.orders.length,2);
  assert.match(placementTable(rows),/Descriptive only/);
});

test('compatibility preserves separate playback, startup, restore, memory, and optional motion observations', () => {
  const rows = records();
  rows.forEach(diagnostics);
  const report = comparePlacement(rows);
  assert.equal(report.clean,true);
  assert.equal(report.scored,false);
  assert.equal(report.meanCpuChangePercent,null);
  const q = report.runs[0].quality;
  assert.deepEqual([q.freshP99Ms,q.repeats,q.drops,q.bootGapMs,q.restoreGapMs,q.gapMs,q.jsGrowth],
    [37,4,3,15,7,3,-300]);
  assert.equal(q.motionChanges,null);
  assert.match(placementTable(rows),/Playback diagnostics enabled/);
  rows[0].motionEnabled = true;
  rows[0].report.motion = {failed:false,samples:30,changes:10,transparent:0,unchangedMs:200};
  assert.throws(() => comparePlacement(rows));
  for (const r of rows) {
    r.motionEnabled = true;
    r.report.motion = {...rows[0].report.motion};
  }
  assert.equal(comparePlacement(rows).runs[0].quality.motionChanges,10);
  rows[3].report.worker.invalidFrames++;
  assert.throws(() => comparePlacement(rows));
});
