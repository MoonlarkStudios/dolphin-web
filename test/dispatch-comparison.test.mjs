// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accuracy,calibration,cpuPlan} from './qualification/hardware/settings.mjs';
import {comparePlacement,placementTable} from './qualification/placement.mjs';
import {placementPair} from './qualification/romd/placement-input.mjs';

function hardware() {
  const plan = cpuPlan('reference','8-11',id => [id,id+12].join(','));
  const samples = () => [999,1000,1001].map(iterations => ({iterations,ms:750}));
  const measure = () => calibration(samples(),samples());
  const before = measure(), after = measure();
  const observed = () => ({polls:4,workerPolls:3,maxWorkerMs:500,affinityVerified:true,
    aggregateQuotas:[],unaccountedPercent:1,smtBusyPercent:2,contenderPercent:[]});
  return {...plan,method:'worker-wasm-v1',before,after,...accuracy(100,before,after),
    noQuota:true,contenders:0,contendersStopped:true,
    isolation:{affinityVerified:true,pressureObserved:null,lowResidual:true,lowSiblingActivity:true},
    observed:{before:observed(),run:observed(),after:observed()}};
}

const digest = digit => digit.repeat(64);
function records() {
  const baselineIdentity = digest('a'), identity = digest('b'), worker = digest('c');
  const pairDigest = placementPair(baselineIdentity,identity,worker);
  const counts = {fragments:3,changed:2,refused:1,inputBytes:500,outputBytes:478};
  const stage = (pass,inputBytes,outputBytes,fields) => ({
    pass,inputBytes,outputBytes,fragments:3,changed:1,refused:2,removedLoads:0,foldedAdds:0,...fields
  });
  return ['control','timing','timing','control'].map((mode,position) => {
    const cpuPerGuestSecond = [500,450,480,600][position], added = mode === 'timing' ? 40 : 0;
    return {schemaVersion:1,suite:'60f2d392-e70a-45bb-ad3c-289021ab60bf',version:'4.2.3-12',
      identity,worker,browser:'123.0.4.1',level:'performance',profile:'reference',assembly:'inline',
      variant:'rust',position,seconds:30,diagnostics:false,motionEnabled:false,hardware:hardware(),
      compiler:{compilerVersion:0x72c00025,codegenMask:0x48270000,layout:0x225b3795,...counts},
      placement:{applied:true,combined:true,baselineIdentity,pairDigest,profileDigest:digest('d'),
        originalDigest:digest('e'),planDigest:digest('f'),tables:{digest:digest('1'),fres:1,frsqrte:2},
        audit:{continuations:0,gained:100,lost:40,indirectGained:2,indirectLost:1,net:61,cpuUs:99},
        plan:{digest:digest('2'),clusters:1,moved:2,gained:100,lost:40,indirectGained:2,indirectLost:1,cpuUs:99},
        proof:{digest:digest('3'),members:2,refused:0,claimed:3,entries:5,fragments:3,continuations:1,
          bytes:500,relocations:12},
        batch:{...counts,digest:digest('4'),stages:[
          stage('guards',500,495,{guards:1}),stage('registers',495,485,{removedLoads:1,foldedAdds:1}),
          stage('branches',485,479,{redirected:1}),stage('repeat',479,484,{carried:0,repeats:1}),
          stage('tables',484,478,{tables:6})]},
        outputTables:{digest:digest('5'),fres:1,frsqrte:1},
        exit:{mode,modules:2,sites:2,skipped:1,added,local:1,external:1,
          roster:digest('6'),sources:digest('7'),candidate:digest('8'),recipe:digest('9')}},
      regions:{modules:2,total:2,compiled:2,entries:5,refused:0,deferred:0,invalid:0,declined:0,stale:0,
        ms:400,bytes:2048+added,codeBytes:1900+added},
      launchMs:1000,readyMs:1450,restoreMs:350,selectMs:1,startup:null,firstRestore:null,
      ack:{pausedAtAck:true,silentAtAck:true,epoch:2,appliedEpoch:2},restored:true,listenerActive:true,chainedDelta:4600,
      coverage:{prior:1,generation:2,loadedTicks:100,startGeneration:2,endGeneration:2,
        startEpoch:2,endEpoch:2,startDelayMs:0.25,endDelayMs:1},
      startTicks:1000,endTicks:1000+30*486000000,windows:[],clockIssue:null,
      cpuMs:30*cpuPerGuestSecond,cpuPerGuestSecond,
      report:{started:true,active:true,paused:false,visible:true,elapsedMs:30000,
        guest:{elapsedMs:30000,guestSeconds:30,speedPercent:100,xfbOutputs:900},
        regions:{ready:true,chained:5000,modules:2}}};
  });
}

test('same-Rust comparison uses actual sizes and timing minus control for both orders',() => {
  const rows = records(), report = comparePlacement(rows);
  assert.deepEqual(report.runs.map(r => r.arm),['control','timing','timing','control']);
  assert.deepEqual(report.orders.map(o => [o.first,o.codeBytes,o.queueBytes,o.window.overlapPercent]),
    [['control',40,40,100],['timing',40,40,100]]);
  assert.deepEqual(report.exit,{modules:2,sites:2,skipped:1,local:1,external:1,added:40});
  assert.equal(report.scored,true);
  assert.equal(Math.round(report.meanCpuChangePercent),-15);
  const text = placementTable(rows);
  assert.match(text,/timing relative to control/);
  assert.match(text,/timing minus control/);
  assert.doesNotMatch(text+JSON.stringify(report),/combined effect|A original|[0-9a-f]{64}|sources|recipe/);
  const h = rows[2].hardware;
  h.observed.run.unaccountedPercent = 10;
  h.isolation.lowResidual = false;
  assert.equal(comparePlacement(rows).meanCpuChangePercent,null);
});

test('verification, changed installations and mixed controls cannot score',() => {
  for (const change of [
    r => r.splice(0,0,{...r[0],position:-1}),
    r => r[0].placement.exit.mode = 'verify',
    r => r[2].placement.exit.mode = 'control',
    r => r[1].placement.exit.hits = 1,
    r => r[1].placement.exit.visits = 2,
    r => delete r[1].placement.exit,
    r => delete r[3].placement.baselineIdentity,
    r => r[2].placement.exit.added++,
    r => r[2].regions.codeBytes++,
    r => r[2].regions.bytes++,
    r => r[1].placement.applied = false,
    r => r[2].coverage.loadedTicks++,
    r => r[0].variant = 'baseline',
    r => r[0].placement.exit.added = 40,
    r => r[1].report.probe = true,
    r => r.slice(1,3).forEach(x => x.placement.batch.digest = digest('0')),
    r => r.slice(1,3).forEach(x => x.placement.proof.digest = digest('0')),
    r => r.slice(1,3).forEach(x => x.placement.exit.sources = digest('0')),
    r => r.slice(1,3).forEach(x => x.worker = digest('0')),
    r => r.forEach(x => x.placement.pairDigest = digest('0')),
    r => r.forEach(x => x.placement.baselineIdentity = digest('0')),
    r => r.forEach(x => x.placement.combined = false)
  ]) {
    const rows = records();
    change(rows);
    assert.throws(() => comparePlacement(rows));
  }
});

test('matching malformed predictions and unequal timing growth fail even after normalization',() => {
  const grow = (row,delta) => {
    row.placement.exit.added += delta;
    row.regions.codeBytes += delta;
    row.regions.bytes += delta;
  };
  const uneven = records();
  grow(uneven[1],1);
  assert.throws(() => comparePlacement(uneven));
  const unchanged = records();
  for (const r of unchanged.slice(1,3)) grow(r,-40);
  assert.throws(() => comparePlacement(unchanged));
  for (const patch of [{modules:0},{sites:3},{skipped:0},{local:0,external:0},{external:2},
    {local:-1},{candidate:'invalid'},{recipe:null},{sources:[]},{roster:''},{unused:0}]) {
    const rows = records();
    for (const r of rows) Object.assign(r.placement.exit,patch);
    assert.throws(() => comparePlacement(rows));
  }
});
