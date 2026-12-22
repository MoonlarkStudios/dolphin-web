// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {accuracy,calibration,cpuPlan} from './qualification/hardware/settings.mjs';
import {clockGrid,readClockGrid} from './qualification/observe/clock-grid.mjs';
import {reportFile} from './qualification/report.mjs';

const suite = '00000000-0000-0000-0000-000000000000';
const gap = 192*1000/44100;
const tick = 1000*512/48000;

function audio() {
  const first = {gapMs:gap,endMs:20*tick,beforeMs:gap,afterMs:gap};
  return {running:true,valid:true,buffers:80,changes:0,clockMs:45*tick,uncoveredMs:2*gap,
    worstGapMs:gap,worstEndMs:20*tick,near435:2,interiorGaps:2,largestInterior:first,firstNear435:first};
}

function record() {
  const plan = cpuPlan('reference','0-3',id => String(id));
  const samples = Array(3).fill({ms:750,iterations:100});
  const before = calibration(samples,samples);
  const observed = {polls:3,workerPolls:3,maxWorkerMs:100,affinityVerified:true,
    aggregateQuotas:[],contenderPercent:[],unaccountedPercent:1,smtBusyPercent:null};
  const hardware = {...plan,method:'worker-wasm-v1',before,after:before,...accuracy(100,before,before),
    contenders:0,contendersStopped:true,noQuota:true,observed:{before:observed,run:observed,after:observed},
    isolation:{affinityVerified:true,pressureObserved:null,lowResidual:true,lowSiblingActivity:true}};
  return {schemaVersion:1,suite,browser:'1.2.3.4',level:'smoke',profile:'reference',position:0,
    identity:'a'.repeat(64),variant:'baseline',version:'4.2.3-12',diagnostics:true,seconds:5,hardware,
    launchMs:1,readyMs:2,restoreMs:3,selectMs:4,restored:true,cpuMs:null,cpuPerGuestSecond:null,
    windows:[],report:{audio:audio(),guest:{speedPercent:100,elapsedMs:5000,guestSeconds:5,xfbOutputs:150}}};
}

test('only one grid point fits the band, independent of the number of elapsed packets',() => {
  const {model:m,play,largestInterior} = clockGrid([record()]);
  assert.ok(Math.abs(m.nearMs-gap) < 1e-10);
  for (const [ticks,packets] of [[20,36],[100,183]])
    assert.ok(Math.abs(ticks*m.tickMs-packets*m.packetMs-gap) < 1e-10);
  assert.ok(m.nearMs-m.gridMs < 4.30 && m.nearMs+m.gridMs >= 4.40);
  assert.equal(play.near435,2);
  assert.equal(play.bracketed,1);
  assert.equal(play.unbracketed,1);
  assert.equal(play.nearOnGrid,1);
  assert.equal(play.alreadyLateByFullGap,1);
  assert.equal(largestInterior.samples,1);
});

test('the local RetroArch checkout matches the modeled packet size and default rate',t => {
  const base = new URL('../vendor/ejs-retroarch/',import.meta.url);
  if (!existsSync(base)) return t.skip('Optional RetroArch checkout absent');
  const {model:m} = clockGrid([record()]);
  const read = path => readFileSync(new URL(path,base),'utf8');
  const driver = read('audio/drivers/openal.c');
  assert.match(driver,/alBufferData\(buffer, AL_FORMAT_STEREO16, al->tmpbuf, OPENAL_BUFSIZE, al->rate\)/);
  assert.equal(Number(driver.match(/#define OPENAL_BUFSIZE\s+(\d+)/)[1])/4,m.sourceFrames);
  assert.equal(Number(read('config.def.h').match(/defined\(EMSCRIPTEN\)\s*#define DEFAULT_OUTPUT_RATE\s+(\d+)/)[1]),m.sourceRate);
});

test('exposes disagreement with either grid and does not infer late submission from duration',() => {
  const row = record(), a = row.report.audio;
  a.clockMs += 0.1;
  a.worstEndMs += 0.1;
  a.worstGapMs = a.firstNear435.gapMs = a.firstNear435.afterMs = 4.35;
  a.firstNear435.beforeMs = -1;
  const result = clockGrid([row]);
  for (const field of ['spans','ends','worst','largestInterior']) assert.equal(result[field].offGrid,1);
  assert.equal(result.play.nearOnGrid,0);
  assert.equal(result.play.lateBeforeStart,0);
  assert.equal(result.play.alreadyLateByFullGap,0);
});

test('keeps unsupported and legacy windows separate from complete bracketed observations',() => {
  const row = record();
  row.startup = {audio:{...audio(),running:false}};
  row.firstRestore = {audio:audio()};
  for (const key of ['largestInterior','firstNear435']) {
    delete row.firstRestore.audio[key];
    delete row.report.audio[key];
  }
  delete row.firstRestore.audio.near435;
  delete row.firstRestore.audio.interiorGaps;
  const result = clockGrid([row]);
  assert.equal(result.spans.samples,2);
  assert.equal(result.startup.unsupported,1);
  assert.equal(result.firstRestore.noCounters,1);
  assert.equal(result.play.bracketed,0);
  assert.equal(result.play.unbracketed,2);
});

test('checks observed packet clocks separately from numerical alignment of older reports',() => {
  const base = {fixed:true,sourceRate:44100,sourceFrames:256,contextRate:48000,
    advances:20,advanceGcdFrames:512};
  const rows = [null,{}, {advanceGcdFrames:1024},{advances:null,advanceGcdFrames:null},
    {sourceRate:48000},{sourceFrames:128},{advanceGcdFrames:256},
    {fixed:false,sourceRate:null,sourceFrames:null}].map((change,position) => {
    const row = {...record(),position};
    row.report.audio.clockMs = 46*tick;
    row.report.audio.packetClock = change && {...base,...change};
    return row;
  });
  const result = clockGrid(rows);
  assert.deepEqual(result.packetClock,{missing:1,match:1,largerMultiple:1,incomplete:1,incompatible:4});
  assert.equal(result.spans.offGrid,0);
  rows[1].report.audio.packetClock.advances = 0;
  assert.throws(() => clockGrid(rows));
});

test('collapses exact copied reports only, rejects repeated launches and inconsistent counters',() => {
  const row = record(), seed = {...record(),position:-1};
  Object.assign(row,{level:'endurance',seconds:120,windows:[record().report,structuredClone(row.report)]});
  seed.windows = [structuredClone(seed.report)];
  const result = clockGrid([row,seed]);
  assert.equal(result.duplicateReports,2);
  assert.equal(result.play.valid,3);
  assert.throws(() => clockGrid([seed,seed]));
  for (const r of [row,seed]) {
    ++r.windows.at(-1).audio.buffers;
    assert.throws(() => clockGrid([r]));
  }
  const invalid = record();
  ++invalid.report.audio.near435;
  assert.throws(() => clockGrid([invalid]));
});

test('reads only suite and seed arrays without disclosing identifiers or parser input',t => {
  const dir = mkdtempSync(join(tmpdir(),'qualification-grid-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const write = (name,data) => writeFileSync(join(dir,name),data);
  write(suite+'.json',JSON.stringify([{...record(),secret:'private'}]));
  write(suite+'.seed.json',JSON.stringify([{...record(),position:-1}]));
  write(suite+'.verify.json','invalid');
  write('other.json','invalid');
  const summary = readClockGrid(dir);
  assert.equal(summary.files,2);
  assert.equal(summary.launches,2);
  assert.deepEqual(JSON.parse(reportFile(['--audio-grid-json',dir])),summary);
  assert.doesNotMatch(JSON.stringify(summary),/private|00000000-|aaaaaaaa|suite|identity|position/);
  write(suite+'.json','private');
  assert.throws(() => reportFile(['--audio-grid-json',dir]),{message:'Invalid audio qualification directory.'});
  assert.throws(() => readClockGrid(dir),{message:'Invalid local qualification aggregates'});
});
