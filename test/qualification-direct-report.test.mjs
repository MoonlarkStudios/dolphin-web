// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {accuracy,calibration,cpuPlan} from './qualification/hardware/settings.mjs';
import {pairedPerformance,qualificationTable,reportFile} from './qualification/report.mjs';
import {directInterval,directSelection} from './qualification/romd/direct-input.mjs';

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

function records() {
  return [false,true,true,false].map((apply,position) => {
    const sha256 = 'f'.repeat(64);
    const sizes = {fragments:9,changed:+apply,inputBytes:500,outputBytes:apply ? 650 : 500};
    const codeBytes = apply ? 870 : 700;
    const cpuPerGuestSecond = [500,480,470,500][position];
    return {schemaVersion:1,suite:'60f2d392-e70a-45bb-ad3c-289021ab60bf',version:'4.2.3-12',
      identity:(apply ? 'a' : 'b').repeat(64),browser:'123.0.4.1',level:'performance',profile:'reference',
      variant:apply ? 'rust' : 'baseline',position,seconds:30,diagnostics:false,hardware:hardware(),
      direct:{sha256,apply,ownerDigest:'7'.repeat(64),mark:false,captured:10,packets:6,candidates:2,groups:5,matched:1,...sizes},
      compiler:apply ? {compilerVersion:0x72c00025,codegenMask:0x48270000,layout:0x225b3795,...sizes} : null,
      ...(apply && {worker:sha256,assembly:'inline'}),
      regions:{modules:5,total:6,compiled:5,entries:11,refused:1,deferred:0,invalid:0,declined:0,stale:0,
        ms:400,bytes:codeBytes+256,codeBytes},
      launchMs:1000,readyMs:1450,restoreMs:350,selectMs:1,startup:null,firstRestore:null,
      ack:{pausedAtAck:true,silentAtAck:true,epoch:2,appliedEpoch:2},restored:true,listenerActive:true,chainedDelta:600,
      startTicks:1000,endTicks:1000+30*486000000,windows:[],clockIssue:null,
      coverage:{prior:1,generation:2,loadedTicks:100,startGeneration:2,endGeneration:2,
        startEpoch:2,endEpoch:2,startDelayMs:0.25,endDelayMs:1},
      cpuMs:30*cpuPerGuestSecond,cpuPerGuestSecond,
      report:{started:true,active:true,paused:false,visible:true,elapsedMs:30000,
        guest:{elapsedMs:30000,guestSeconds:30,speedPercent:100,xfbOutputs:900},
        regions:{ready:true,chained:1000,modules:5}}};
  });
}

test('direct comparison reconciles both compilation and queue deltas across orders', () => {
  const rows = records();
  const result = pairedPerformance(rows);
  assert.equal(result.clean,true);
  assert.equal(result.direct.fragmentGrowth,150);
  assert.equal(result.direct.codeGrowth,170);
  assert.deepEqual(result.orders.map(o => o.delta),[-20,-30]);
  const text = qualificationTable(rows);
  assert.match(text,/Rust direct first/);
  assert.match(text,/Fragment growth 150 bytes, queued Wasm growth 170 bytes/);
  assert.doesNotMatch(text,/Rust batch|Fast\/s/);
});

test('register-save selection binds the exact module to both control and candidate', () => {
  const abi = 'register_save_v1', sha256 = 'a'.repeat(64);
  const direct = {abi,sha256,trailer:'LAB1',file:'data/cores/dolphin-webgpu/direct/register-save.wasm'};
  const pair = {direct,worker:{sha256:'b'.repeat(64)}};
  assert.deepEqual(directSelection(pair,'baseline'),{direct:{apply:false,abi,sha256}});
  assert.deepEqual(directSelection(pair,'rust'),{direct:{apply:true,abi,sha256},worker:sha256,assembly:'inline'});
  for (const wrong of [{abi:'paired_v1'},{abi:null},{trailer:'LAB2'},
    {file:'data/cores/dolphin-webgpu/direct/paired-worker.wasm'}]) {
    assert.throws(() => directSelection({...pair,direct:{...direct,...wrong}},'rust'),/Invalid/);
  }
});

test('direct comparisons require one ABI and interpret legacy receipts as paired-single', () => {
  const rows = records();
  rows[0].direct.abi = 'paired_v1';
  assert.equal(pairedPerformance(rows).direct.abi,'paired_v1');
  for (const abi of ['register_save_v1','unknown',null]) {
    rows[0].direct.abi = abi;
    assert.equal(pairedPerformance(rows),null);
    assert.throws(() => qualificationTable(rows),/Invalid/);
  }
  for (const row of rows) row.direct.abi = 'register_save_v1';
  assert.equal(pairedPerformance(rows).direct.abi,'register_save_v1');
  assert.match(qualificationTable(rows),/One register-save replacement/);
  rows[1].diagnostics = true;
  assert.equal(pairedPerformance(rows),null);
});

test('register-save smoke uses two entry counters and refuses counter or ABI drift', () => {
  const abi = 'register_save_v1';
  const start = {abi,hot:50,fallback:7}, end = {abi,hot:350,fallback:22};
  const delta = directInterval(start,end,abi);
  assert.deepEqual(delta,{hot:300,fallback:15});
  for (const wrong of [{abi:'paired_v1'},{fallback:6},{cold:0},{hot:undefined}])
    assert.throws(() => directInterval(start,{...end,...wrong},abi));
  assert.throws(() => directInterval(start,end,'paired_v1'));
  const r = records()[1];
  Object.assign(r,{level:'smoke',diagnostics:true});
  Object.assign(r.direct,{abi,mark:true,...delta});
  const text = qualificationTable([r]);
  assert.match(text,/Register save\/s\s+Fallback\/s/);
  assert.match(text,/300\s+15\s+10\.00\s+0\.50/);
  assert.match(text,/No comparable/);
  assert.doesNotMatch(text,/paired-single|Interpreter\/s|completions/);
  for (const wrong of [{interpreted:0},{cold:0},{fallback:undefined},{mark:false}])
    assert.throws(() => qualificationTable([{...r,direct:{...r.direct,...wrong}}]),/Invalid/);
  delete r.direct.fallback;
  assert.throws(() => qualificationTable([r]),/Invalid/);
});

test('direct pairs reject drift, missing receipts, extra owners, hidden markers and partial installation', () => {
  for (const mutate of [
    ([a]) => a.direct.ownerDigest = '8'.repeat(64),
    rows => rows.forEach(row => delete row.direct.ownerDigest),
    ([a]) => { delete a.direct; },
    rows => { for (const r of rows) delete r.direct; },
    rows => { for (const r of rows) delete r.coverage; },
    ([a]) => ++a.direct.candidates,
    ([a]) => a.direct.sha256 = 'e'.repeat(64),
    ([,b]) => b.direct.apply = false,
    ([,b]) => b.direct.mark = true,
    ([,b]) => b.direct.hot = 10,
    ([,b]) => b.compiler.refused = 8,
    ([,b]) => b.compiler.codegenMask ^= 1,
    ([,b]) => --b.compiler.inputBytes,
    ([,b]) => b.assembly = 'worker',
    ([,b,c]) => b.worker = c.worker = 'c'.repeat(64),
    ([a]) => { ++a.direct.inputBytes; ++a.direct.outputBytes; },
    ([,b]) => { ++b.direct.outputBytes; ++b.compiler.outputBytes; },
    ([a]) => ++a.regions.entries,
    ([,b]) => ++b.regions.declined,
    ([,b]) => ++b.regions.bytes,
    ([,b]) => { ++b.regions.bytes; ++b.regions.codeBytes; },
    ([,b,c]) => { for (const r of [b,c]) Object.assign(r.regions,{codeBytes:700,bytes:956}); },
    ([,b,c]) => { for (const r of [b,c]) Object.assign(r.regions,{codeBytes:701,bytes:957}); },
    ([,b]) => ++b.coverage.loadedTicks,
    ([a]) => a.inputProbe = {},
    rows => { for (const r of rows) r.direct.matched = 2; },
    rows => { for (const r of rows) r.direct.groups = 4; }
  ]) {
    const rows = records();
    mutate(rows);
    assert.equal(pairedPerformance(rows),null);
  }
});

test('marked smoke rates use guest time and distinguish entry counts from completions', () => {
  const r = records()[1];
  Object.assign(r,{level:'smoke',diagnostics:true,secret:'private'});
  Object.assign(r.direct,{mark:true,hot:300,cold:30,fallback:15,interpreted:3});
  Object.assign(r.report.guest,{elapsedMs:60000,speedPercent:50});
  const text = qualificationTable([r]);
  assert.match(text,/300\s+30\s+15\s+3\s+10\.00\s+1\.00\s+0\.50\s+0\.10/);
  assert.match(text,/count entries/);
  assert.match(text,/No comparable/);
  assert.doesNotMatch(text,/private/);
  r.direct.matched = r.direct.changed = r.compiler.changed = 2;
  assert.throws(() => qualificationTable([r]),/Invalid/);
  r.direct.matched = r.direct.changed = r.compiler.changed = 1;
  delete r.direct.hot;
  assert.throws(() => qualificationTable([r]),/Invalid/);
});

test('portable performance summary omits source, artifact, device and suite identities',t => {
  const dir = mkdtempSync(join(tmpdir(),'dolphin-pair-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'private.json');
  const rows = records(), args = ['--performance-json',file];
  writeFileSync(file,JSON.stringify(rows));
  const text = reportFile(args);
  assert.deepEqual(JSON.parse(text),pairedPerformance(rows));
  for (const r of rows) for (const key of [r.suite,r.identity,r.browser,r.direct.sha256,r.direct.ownerDigest])
    assert.ok(!text.includes(key));
  writeFileSync(file,JSON.stringify(rows.slice(1)));
  assert.throws(() => reportFile(args),{message:'Invalid performance comparison file.'});
});
