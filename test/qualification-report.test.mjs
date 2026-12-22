// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {accuracy,calibration,cpuPlan} from './qualification/hardware/settings.mjs';
import {compareSteering} from './qualification/steering.mjs';
import {coverage} from './qualification/romd/window.mjs';
import {clientTable,pairedPerformance,qualificationTable,reportFile} from './qualification/report.mjs';
import {cpuGroups} from './guest-cpu.mjs';
import {compilerEvents} from './qualification/romd/picture-compiler.mjs';

function hardware(name = 'reference',mask = '8-11') {
  const plan = cpuPlan(name,mask,id => [id,id+12].join(','));
  const contenders = plan.target === 100 ? 0 : plan.cores;
  const samples = rate => [rate,rate+1,rate-1].map(iterations => ({iterations,ms:750}));
  const reading = () => calibration(samples(1000),samples(plan.target*10));
  const before = reading(), after = reading();
  const observed = () => ({
    polls:5,workerPolls:3,maxWorkerMs:700,affinityVerified:true,aggregateQuotas:[],
    unaccountedPercent:1,smtBusyPercent:2,contenderPercent:Array(contenders).fill(20)
  });
  return {...plan,method:'worker-wasm-v1',before,after,...accuracy(plan.target,before,after),
    noQuota:true,contenders,contendersStopped:true,
    isolation:{affinityVerified:true,pressureObserved:contenders ? true : null,
      lowResidual:true,lowSiblingActivity:true,exclusiveReservation:false},
    observed:{before:observed(),run:observed(),after:observed()}};
}

const suite = '60f2d392-e70a-45bb-ad3c-289021ab60bf';
function records() {
  return ['baseline','rust','rust','baseline'].map((variant,position) => {
    const rust = variant === 'rust';
    const cpuPerGuestSecond = [500,450,460,500][position];
    return {schemaVersion:1,suite,browser:'123.0.1.2',level:'performance',position,profile:'reference',
      identity:(rust ? 'a' : 'b').repeat(64),variant,diagnostics:false,seconds:30,version:'4.2.3-12',
      hardware:hardware(),launchMs:2500,readyMs:4000,restoreMs:800,selectMs:10,
      startup:null,firstRestore:null,restored:true,clockIssue:null,
      ack:{pausedAtAck:true,silentAtAck:true,epoch:1,appliedEpoch:1},
      ...(rust ? {worker:'c'.repeat(64),compiler:{changed:5}} : {compiler:null}),
      chainedDelta:4000,cpuMs:cpuPerGuestSecond*30,cpuPerGuestSecond,
      report:{started:true,visible:true,active:true,paused:false,elapsedMs:30000,
        regions:{ready:true,modules:42,chained:4100},
        guest:{speedPercent:100,elapsedMs:30000,guestSeconds:30,xfbOutputs:900}},windows:[]};
  });
}

test('picture interval replay includes bounded work without qualifying a CPU score',() => {
  const row = records()[0];
  const work = Object.fromEntries(['cpuSleepUs','gpuWorkUs','flushWaitUs','consumerWaitUs','guestTicks',
    'presentSleepUs','textures','decodeUs','uploadUs','shaders','pipelines','pipelineUs','glslangUs','nagaUs']
    .map(k => [k,[10,25]]));
  const stage = {count:10,silentMs:100};
  Object.assign(row,{level:'compatibility',variant:'release',version:'4.2.3-5',
    identity:'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6',
    diagnostics:true,motionEnabled:false,pipeline:{version:2,endMs:18700,ms:700,
      vi:stage,swaps:stage,fresh:{count:1,silentMs:695},held:1,unknown:0,delayed:1,maxLagMs:3,
      preceding:{min:38,max:43,innerMs:680,outerMs:725,work},
      copies:{min:1,max:1,innerMs:685,outerMs:710,work}}});
  row.report.worker = {new:1600,invalidFrames:0,fresh:{maxEndMs:18700,maxMs:700},longest:{repeat:9}};
  const report = qualificationTable([row]);
  assert.match(report,/Before\s+38\.\.43/);
  assert.match(report,/Gap\s+1\.\.1/);
  assert.equal(pairedPerformance([row]),null);
  row.pipeline.copies.work.shaders = [-1,8];
  assert.throws(() => qualificationTable([row]));
  work.shaders = [0,12];
  Object.assign(work,{discReads:[1,2],discWaits:[1,2],discReadUs:[3500,6000],
    discWaitUs:[2200,3000],efbWaitUs:[0,0]});
  row.pipeline.version = 3;
  row.pipeline.copies.cpu = {minMs:337,maxMs:440,uncertaintyMs:6};
  row.pipeline.preceding.cpu = null;
  const timing = qualificationTable([row]);
  assert.match(timing,/Thread CPU/);
  assert.match(timing,/337\.0\.\.440\.0/);
  assert.match(timing,/3\.5\.\.6\.0/);

  const groups = Object.fromEntries(cpuGroups.map(k => [k,Number(k === 'unknown')]));
  const sample = {total:1,idle:0,program:1,maxSilenceUs:500000,groups,leaves:[],frames:[]};
  row.pipeline.stacks = {resetUs:1000,preceding:sample,gap:sample};
  const trace = compilerEvents({pid:7,tid:12});
  const mark = (name,ts) => ({pid:7,name:'dolphin.picture.'+name,cat:'blink.user_timing',ph:'I',ts});
  trace.collect({value:[mark('begin',2000),
    {pid:7,tid:12,cat:'v8.wasm',name:'wasm.SyncCompile',ph:'X',ts:18100000,dur:6060},
    mark('end',19000000)]});
  row.pipeline.compiler = trace.measure(3000,4000,row.pipeline);
  const detailed = qualificationTable([row]);
  assert.match(detailed,/unknown 1/);
  assert.match(detailed,/Gap\s+6\.1\.\.6\.1\s+compile\s+1\s+0\s+0\s+6\.06\s+-\s+1/);
  assert.match(detailed,/instantiate\s+0\s+0\s+0\s+-\s+-\s+0/);
  assert.equal(pairedPerformance([row]),null);
  row.clockIssue = 'task-lost';
  assert.throws(() => qualificationTable([row]));
});

test('steering comparisons align clock domains, reject mixed checkpoints and exclude CPU scoring',() => {
  const base = records()[0];
  const rows = ['standard','delayed','delayed','standard'].map((condition,position) => {
    const scheduledMs = [0,2000,4000,6000,8000,10000,12000,14000,16000,
      condition === 'standard' ? 18000 : 19300];
    const downMs = scheduledMs.map(n => n+1), upMs = [...scheduledMs.slice(1),20000];
    const events = list => list.map(n => ({eventMs:n+5,deliveryMs:n+7}));
    const start = {ticks:486000000,epoch:1,generation:1,atMs:4};
    const end = {...start,ticks:21*486000000+10*486000,atMs:20014};
    const proof = coverage({generation:0},{generation:1,ticks:0},base.ack,start,end,null,null);
    const fresh = {maxMs:300,maxEndMs:18200,hz:52,p99Ms:35,frames:1040,firstMs:5,ageMs:15};
    return {...structuredClone(base),position,level:'compatibility',seconds:20,listenerActive:true,
      diagnostics:true,motionEnabled:false,cpuMs:null,cpuPerGuestSecond:null,
      report:{...base.report,elapsedMs:20015,worker:{fresh,invalidFrames:0,new:1040},
        guest:{...base.report.guest,elapsedMs:20010,guestSeconds:20.01,speedPercent:100000*20.01/20010,fences:2}},
      steering:{proof,start,end,
        timing:{condition,scheduledMs,downMs,upMs,startedMs:scheduledMs.with(0,1),
          lateMs:scheduledMs.map((_,i) => i ? 0 : 1),late:false,aligned:true,startOffsetMs:5,uncertaintyMs:1},
        events:{valid:true,uncertaintyMs:1,down:events(downMs),up:events(upMs),private:'private'}}};
  });
  const result = compareSteering(rows);
  assert.ok(result.clean);
  assert.deepEqual(result.observations.map(r => r.beforeRequest),[false,true,true,false]);
  assert.equal(result.observations[0].maxDeliveryLagMs,3);
  for (const edit of [
    r => r.report.worker.fresh.ageMs = 750,
    r => r.report.worker.fresh.firstMs = 301,
    r => r.steering.events.down[9].deliveryMs += 110
  ]) {
    const incomplete = structuredClone(rows);
    edit(incomplete[1]);
    assert.equal(compareSteering(incomplete).clean,false);
  }
  assert.doesNotMatch(JSON.stringify(result),/private|ticks|suite/);
  assert.equal(pairedPerformance(rows),null);
  assert.throws(() => compareSteering(rows.slice(1)));
  for (const edit of [
    r => ++r.steering.proof.loadedTicks, r => ++r.steering.end.ticks,
    r => r.steering.timing.condition = 'standard', r => r.steering.events.down.pop(),
    r => r.steering.timing.uncertaintyMs = 0.5,
    r => r.steering.timing.startOffsetMs += 60000, r => r.steering.timing.upMs[9]--,
    r => r.steering.events.up[9].deliveryMs += 60000, r => r.report.elapsedMs = 20000,
    r => r.report.worker.fresh.maxEndMs = 100, r => r.report.guest.fences++,
    r => r.report.worker.fresh.ageMs = 2100, r => r.report.worker.fresh.firstMs = -1,
    r => r.variant = 'rust', r => r.identity = 'a'.repeat(64)
  ]) {
    const bad = structuredClone(rows);
    edit(bad[1]);
    assert.throws(() => compareSteering(bad));
  }
  rows[2].steering.events.valid = false;
  assert.equal(compareSteering(rows).clean,false);
});

test('only same-suite, production-shaped, restored ABBA runs pair, with signed normalized CPU deltas', () => {
  const rows = records();
  const pair = pairedPerformance(rows);
  assert.equal(pair.clean,true);
  assert.deepEqual(pair.orders.map(p => p.delta),[-50,-40]);
  assert.deepEqual(pair.orders.map(p => p.percent.toFixed(2)),['-10.00','-8.00']);
  assert.match(qualificationTable(rows),/Baseline first.*-10\.00\nRust first.*-8\.00/);
  assert.equal(pairedPerformance(rows.slice(0,3)),null);
  for (const mutate of [
    r => r.suite = suite.replace('60','80'),
    r => r.level = 'compatibility',
    r => r.position = 2,
    r => r.browser = '124.0.1.0',
    r => r.hardware = hardware('reference','4-7'),
    r => r.identity = rows[0].identity,
    r => r.worker = 'd'.repeat(64),
    r => r.diagnostics = true,
    r => r.comparison = {matched:true},
    r => r.steering = {},
    r => r.report.motion = {},
    r => r.report.longTasks = {},
    r => r.seconds = 20,
    r => r.restored = false,
    r => r.ack.epoch++,
    r => r.ack.silentAtAck = false,
    r => r.report.hidden = 1,
    r => r.report.elapsedMs = 1000,
    r => r.report.active = false,
    r => r.report.regions.ready = false,
    r => r.report.guest.xfbOutputs = 0,
    r => r.compiler.changed = 0,
    r => r.chainedDelta = 0,
    r => r.clockIssue = 'private',
    r => r.cpuMs = r.cpuPerGuestSecond = null
  ]) {
    const trial = records();
    mutate(trial[1]);
    assert.equal(pairedPerformance(trial),null);
  }
  const seed = {...rows[0],position:-1,seconds:5};
  assert.match(qualificationTable([seed]),/No comparable/);
});

test('assembly timing requires both orders with the same compiler outputs and settings', () => {
  const rows = records().map(row => ({
    ...row, variant:'rust', worker:'c'.repeat(64), regions:{codeBytes:9000,compiled:42,modules:42},
    compiler:row.variant === 'rust' ? {changed:5,compiled:42} : {changed:5}, assembly:row.variant === 'rust' ? 'worker' : 'inline'
  }));
  assert.equal(pairedPerformance(rows).assembly,true);
  assert.match(qualificationTable(rows),/Inline first.*-10\.00\nWorker first.*-8\.00/);
  for (const mutate of [
    r => r[0].worker = 'd'.repeat(64),
    r => r[2].compiler.changed++,
    r => r[1].compiler.compiled--,
    r => delete r[2].compiler.compiled,
    r => r[0].regions.compiled--,
    r => r[3].regions.modules++,
    r => r[3].regions.codeBytes++,
    r => r[0].assembly = 'worker',
    r => r[2].assembly = 'inline',
    r => r[1].diagnostics = true,
    r => r[1].level = 'compatibility'
  ]) {
    const trial = structuredClone(rows);
    mutate(trial);
    assert.equal(pairedPerformance(trial),null);
  }
});

test('hardware summaries are recalculated and genuine misses retain descriptive deltas only', () => {
  const rows = records();
  const h = rows[0].hardware;
  h.observed.run.smtBusyPercent = 12;
  assert.throws(() => pairedPerformance(rows),/Invalid/);
  h.isolation.lowSiblingActivity = false;
  assert.equal(pairedPerformance(rows).clean,false);
  assert.match(qualificationTable(rows),/Descriptive only/);
  h.before.percent++;
  assert.throws(() => pairedPerformance(rows),/Invalid/);
  h.before.percent--;
  h.after.loaded.forEach(s => { s.iterations += 70; });
  h.after = calibration(h.after.baseline,h.after.loaded);
  Object.assign(h,accuracy(h.target,h.before,h.after));
  assert.match(qualificationTable(rows),/107\.0/);
  rows[2].cpuPerGuestSecond++;
  assert.throws(() => qualificationTable(rows),/Invalid/);
});

test('smoke output identifies the build, save boundary and duplicated assembly', () => {
  const row = records()[1];
  Object.assign(row,{level:'smoke',assembly:'worker',diagnostics:true,
    resumeSave:{preparingBefore:true,preparingAfter:true,restore:row.ack},
    comparison:{matched:true,compared:42,bytes:900,coverage:{
      owners:3,found:2,exact:1,duplicate:false,groups:1,secret:'private'
    }}});
  const summary = qualificationTable([row]);
  assert.match(summary,/aaaaaaaaaaaa\s+cccccccccccc/);
  assert.match(summary,/yes\s+yes\s+yes\s+yes\s+42\s+900\s+3\s+2\s+1\s+no\s+1/);
  assert.match(summary,/Smoke replay duplicates assembly/);
  assert.doesNotMatch(summary,/private/);
});

test('diagnostic rows retain missing CPU and playback evidence without disclosing private fields', () => {
  const row = records()[0];
  Object.assign(row,{level:'compatibility',profile:'budget',hardware:hardware('budget'),
    cpuMs:null,cpuPerGuestSecond:null,clockIssue:'private',diagnostics:true});
  row.report.motion = {changes:18,samples:30,maxReadMs:3.1};
  row.report.longTasks = {count:2,maxMs:134,maxEndMs:321};
  row.report.worker = {dropped:0,fresh:{hz:30,p999Ms:43.2}};
  row.report.audio = {valid:true,running:true,uncoveredMs:5.5};
  row.startup = row.firstRestore = {...row.report,secret:'private'};
  const text = qualificationTable([row]);
  assert.match(text,/0\/boot/);
  assert.match(text,/0\/load/);
  assert.match(text,/18\/30/);
  assert.match(text,/Task end.*Audio end/);
  assert.match(text,/0\/play1\s+2\s+134\.0\s+321\.0/);
  assert.match(text,/43\.2/);
  assert.match(text,/5\.5/);
  assert.match(text,/No comparable/);
  for (const secret of ['private',row.suite,row.identity,row.browser,row.hardware.cpus]) assert.ok(!text.includes(secret));
});

test('preparation, post-picture audio, first restore and play use distinct fixed fields', () => {
  const row = records()[0];
  const stage = (gap,jsBytes) => ({audio:{valid:true,running:true,uncoveredMs:gap},memory:{jsBytes}});
  Object.assign(row,{level:'smoke',diagnostics:true,regions:{ms:1250,codeBytes:8192,bytes:9456},
    startup:stage(12.5,6000),firstRestore:stage(4.3,8000)});
  row.report.worker = {repeat:17,dropped:3,fresh:{hz:24}};
  row.report.memory = {wasmBytes:65536,wasmGrowth:0,jsBytes:8500,jsGrowth:-500};
  row.report.audio = {valid:true,running:true,uncoveredMs:2.8,
    packetClock:{fixed:true,sourceFrames:256,sourceRate:44100,contextRate:48000,
      advances:35,advanceGcdFrames:512,unknown:'private'}};
  const text = qualificationTable([row]);
  assert.match(text,/Prep ms\s+Code bytes\s+Queue bytes\s+Boot gap ms\s+Load gap ms/);
  assert.match(text,/1250\s+8192\s+9456\s+12\.5\s+4\.3/);
  assert.match(text,/65536\s+0\s+6000\s+8000\s+8500\s+-500/);
  assert.match(text,/Fresh Hz\s+Repeats\s+Drops/);
  assert.match(text,/0\/play1\s+Yes\s+256\s+44100\s+48000\s+35\s+512/);
  assert.match(text,/0\/play1.*24\.0\s+17\s+3\s+-\s+2\.8/);
  row.startup.audio.valid = false;
  row.firstRestore.audio = null;
  row.report.memory.jsBytes = row.regions.bytes = 'private';
  const unavailable = qualificationTable([row]);
  assert.match(unavailable,/1250\s+8192\s+-\s+invalid\s+-/);
  assert.doesNotMatch(unavailable,/private/);
});

test('endurance sums guest time once for the bracketed thread clock and keeps each window', () => {
  const row = records()[0];
  Object.assign(row,{level:'endurance',diagnostics:true,seconds:900,cpuMs:450000});
  row.report.guest = {elapsedMs:60000,guestSeconds:60,xfbOutputs:1800,speedPercent:100};
  row.report.memory = {wasmBytes:65536,wasmGrowth:0,jsBytes:7500,jsGrowth:20};
  row.windows = Array.from({length:15},() => structuredClone(row.report));
  row.windows[0].memory = {wasmBytes:32768,wasmGrowth:0,jsBytes:5300,jsGrowth:300};
  const text = qualificationTable([row]);
  assert.match(text,/900\.00\s+450000\.0\s+500\.0/);
  assert.match(text,/65536\s+32768\s+-\s+-\s+7500\s+2500/);
  assert.match(text,/play15/);
  row.windows.pop();
  assert.throws(() => qualificationTable([row]),/Invalid/);
});

function endurance(seconds = 900) {
  const row = records()[0];
  const minutes = seconds/60;
  const windows = Array.from({length:minutes},(_,i) => {
    const part = i < 5 ? 0 : i >= minutes-5 ? 2 : 1;
    const elapsedMs = 60002+1000*part, guestSeconds = 60-3*part, frames = 3000-300*part;
    const gap = i === 6 ? 4.35 : i === 12 ? 8 : 0;
    return {...row.report,elapsedMs,private:'private-input',
      guest:{fences:2,elapsedMs:elapsedMs-2,guestSeconds,xfbOutputs:3600,
        speedPercent:100000*guestSeconds/(elapsedMs-2)},
      worker:{new:frames,repeat:200,older:0,unknown:0,invalidFrames:0,dropped:2,
        fresh:{frames,hz:frames*1000/elapsedMs,intervals:frames-1,firstMs:10,ageMs:10,
          p50Ms:20,p95Ms:24,p99Ms:25+i,p999Ms:35+i,maxMs:55+i,maxEndMs:1000,over50Ms:1}},
      audio:{running:true,buffers:4000,changes:0,valid:true,clockMs:elapsedMs-2,
        uncoveredMs:gap,worstGapMs:gap,worstEndMs:gap ? 900 : null,
        interiorGaps:Number(gap > 0),near435:Number(gap === 4.35)},
      motion:{samples:60,changes:[59,0,40][part],transparent:0,failed:false,maxReadMs:6,
        maxReadEndMs:100,maxUnchangedMs:part === 1 ? 59000 : 1000}};
  });
  const guest = windows.reduce((total,w) => total+w.guest.guestSeconds,0);
  return {...row,level:'endurance',diagnostics:true,seconds,windows,report:windows.at(-1),
    cpuMs:row.cpuPerGuestSecond*guest,private:'private-input'};
}

function enduranceReport(t) {
  const dir = mkdtempSync(join(tmpdir(),'endurance-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'private-input.json');
  return rows => {
    writeFileSync(path,JSON.stringify(rows));
    return JSON.parse(reportFile(['--endurance-json',path]));
  };
}

test('endurance uses aggregate guest and observer clocks, minute tails and within-window motion',t => {
  const row = endurance();
  const text = qualificationTable([row]);
  assert.match(text,/Review playback windows 6, 7, 8, 9, 10\./);
  assert.match(text,/First 5/);
  assert.match(text,/Last 5/);
  assert.doesNotMatch(qualificationTable([{...row,restored:false}]),/Last 5/);
  const result = enduranceReport(t)([row]);
  const {all,first,last,...metadata} = result;
  assert.deepEqual(metadata,{schemaVersion:1,identity:row.identity,version:row.version,
    browser:row.browser,profile:row.profile,variant:row.variant,clean:true,cpuPerGuestSecond:500});
  assert.doesNotMatch(JSON.stringify(result),/private|suite|hardware|siblings|cpus/);
  assert.ok(!JSON.stringify(result).includes(row.suite));
  assert.deepEqual([all,first,last].map(s => [s.windows,s.liveWindows,s.guestSeconds]),
    [[15,15,855],[5,5,300],[5,5,270]]);
  assert.ok(Math.abs(all.speedPercent-100000*855/(5*(60000+61000+62000))) < 1e-8);
  assert.ok(Math.abs(all.worker.hz-1000*40500/(5*(60002+61002+62002))) < 1e-8);
  assert.deepEqual([all,first,last].map(({worker:w}) =>
    [w.frames,w.repeats,w.drops,w.windowsWithoutFresh,w.worstP99Ms,w.worstP999Ms,w.longestMs]),
    [[40500,3000,30,0,39,49,69],[15000,1000,10,0,29,39,59],[12000,1000,10,0,39,49,69]]);
  assert.deepEqual([all,first,last].map(({motion:m}) => [m.changes,m.comparisons,m.staticWindows]),
    [[495,885,5],[295,295,0],[200,295,0]]);
  assert.deepEqual([all,first,last].map(({audio:a}) => [a.uncoveredMs,a.worstGapMs,a.interiorGaps,a.near435]),
    [[12.35,8,2,1],[0,0,0,0],[8,8,1,0]]);
});

test('endurance keeps measured stalls separate from missing or invalid channels',t => {
  const read = enduranceReport(t), row = endurance();
  const worker = row.windows[0].worker;
  worker.new = 0;
  worker.fresh = {frames:0,hz:0,intervals:0,firstMs:null,ageMs:null,p50Ms:null,p95Ms:null,
    p99Ms:null,p999Ms:null,maxMs:null,maxEndMs:null,over50Ms:0};
  row.windows[1].guest.fences = 1;
  const stalled = read([row]);
  assert.equal(stalled.all.liveWindows,14);
  assert.equal(stalled.first.worker.windowsWithoutFresh,1);
  assert.equal(stalled.first.worker.frames,12000);
  row.windows[0].motion.changes = 0;
  row.windows[6].guest.xfbOutputs = 0;
  row.windows[11].motion.changes = 0;
  const stationary = read([row]);
  assert.deepEqual(stationary.all.staticWithOutput,[6,8,9,10,12]);
  assert.deepEqual(stationary.last.staticWithOutput,[12]);
  assert.equal(stationary.first.motion.staticWindows,1);
  assert.deepEqual(stationary.first.staticWithOutput,[]);
  assert.equal(stalled.last.worker.windowsWithoutFresh,0);
  delete row.windows[2].worker;
  row.windows[6].audio.valid = false;
  row.windows[12].motion.failed = true;
  const {all,first,last} = read([row]);
  assert.deepEqual([all.worker,all.audio,all.motion],[null,null,null]);
  assert.equal(first.worker,null);
  assert.equal(all.staticWithOutput,null);
  assert.ok(first.motion && first.audio && last.worker && last.audio);
  assert.equal(last.motion,null);
  for (const w of row.windows) {
    delete w.worker;
    delete w.motion;
    delete w.audio;
  }
  assert.match(qualificationTable([row]),/play15/);
  assert.equal(read([row]).last.audio,null);
});

test('endurance localizes stationary windows without inferring input delivery or joining clocks',t => {
  const read = enduranceReport(t), row = endurance();
  for (const [i,w] of row.windows.entries()) {
    w.regions = {...w.regions,chained:(i+1)*100};
    w.input = {keyDown:31,keyUp:31,private:'private-input'};
    Object.assign(w.guest,{inputSamples:2,inputChanges:i%2});
  }
  row.windows[4].elapsedMs = 59999;
  row.windows[6].guest.elapsedMs = 59999;
  row.windows[6].guest.speedPercent = 100000*row.windows[6].guest.guestSeconds/59999;
  row.windows[7].regions.chained = 1;
  row.windows[8].guest.inputSamples = 1;
  row.windows[9].input.keyDown = 'private-input';
  const {all} = read([row]);
  assert.equal(all.liveWindows,13);
  const context = all.motionContext;
  assert.deepEqual(context.map(w => w.minute),[4,5,6,7,8,9,10,11]);
  assert.deepEqual(context[2],{minute:6,changes:0,comparisons:59,belowThreshold:null,draws:null,skipped:null,
    xfbOutputs:3600,fresh:2700,
    drops:2,chainsBetweenEnds:100,keyDown:31,keyUp:31,padChanged:true});
  assert.equal(context[3].padChanged,false);
  assert.equal(context[4].chainsBetweenEnds,null);
  assert.equal(context[5].padChanged,null);
  assert.equal(context[6].keyDown,null);
  assert.doesNotMatch(JSON.stringify(all),/private/);
  assert.doesNotMatch(qualificationTable([row]),/private/);
  row.windows[0].motion.changes = 0;
  assert.equal(read([row]).all.motionContext[0].chainsBetweenEnds,null);
});

test('endurance reports renderer counters and subthreshold changes only for measured windows',t => {
  const read = enduranceReport(t), row = endurance();
  for (const w of row.windows) {
    w.worker.render = {draws:5000,presents:3200,missPipe:1,missBg:2,skipDraw:3,private:'private-input'};
    w.motion.belowThreshold = w.motion.changes ? 0 : 17;
  }
  const {all} = read([row]);
  assert.deepEqual(all.worker.render,{draws:75000,presents:48000,missPipe:15,missBg:30,skipDraw:45});
  assert.equal(all.motion.belowThreshold,85);
  assert.equal(all.motionContext[2].belowThreshold,17);
  assert.equal(all.motionContext[2].draws,5000);
  assert.equal(all.motionContext[2].skipped,3);
  assert.match(qualificationTable([row]),/Draws +Presents +Miss pipe/);
  assert.doesNotMatch(qualificationTable([row]),/private/);
  delete row.windows[0].worker.render;
  row.windows[0].motion.belowThreshold = 1;
  const missing = read([row]);
  assert.equal(missing.all.worker.render,null);
  assert.equal(missing.all.motion.belowThreshold,null);
  assert.equal(missing.last.worker.render.draws,25000);
});

test('endurance accepts only one restored reference diagnostic with verified clocks and hardware',t => {
  const read = enduranceReport(t);
  for (const seconds of [900,1800,3600,28800])
    assert.equal(read([endurance(seconds)]).all.windows,seconds/60);
  const row = endurance();
  for (const data of [[],row,[row,row],[endurance(840)],records().slice(0,1)])
    assert.throws(() => read(data));
  for (const edit of [
    r => r.position++, r => r.diagnostics = false, r => r.restored = false,
    r => delete r.ack, r => r.ack.appliedEpoch++, r => r.ack.silentAtAck = false,
    r => Object.assign(r,{profile:'budget',hardware:hardware('budget')}),
    r => r.cpuMs++, r => r.windows[3].guest.speedPercent++, r => r.hardware.before.percent++,
    r => r.windows.pop(), r => r.report = r.windows[0], r => r.browser = 'private-input',
    r => r.identity = 'private-input'
  ]) {
    const bad = structuredClone(row);
    edit(bad);
    assert.throws(() => read([bad]),error => !error.message.includes('private-input'));
  }
  row.hardware.observed.run.smtBusyPercent = 12;
  row.hardware.isolation.lowSiblingActivity = false;
  assert.equal(read([row]).clean,false);
});

function client() {
  return {version:1,complete:true,overlay:false,motionEnabled:false,syncEnabled:false,
    elapsedMs:1000,hidden:0,resets:0,fenceFailures:0,started:true,active:true,visible:true,paused:false,
    capabilities:{secureContext:true,crossOriginIsolated:true,sharedArrayBuffer:true,
      wasmSimd:true,wasmThreads:true,wasmSimdThreads:true,webgpu:true,jspi:true,
      webgl2:true,offscreen:true,presentation:false,audioSchedule:false,fence:false},
    raf:{frames:0,intervals:0,over50Ms:0},input:{keyDown:0,keyUp:0,pointerDown:0,pointerUp:0},memory:{}};
}

test('CLI keeps operator imports separate and does not echo untrusted JSON or paths', t => {
  const dir = mkdtempSync(join(tmpdir(),'report-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'private');
  const run = (...args) => reportFile([...args,path]);
  const c = client();
  c.memory = {wasmBytes:131072,wasmGrowth:0,jsBytes:8300,jsGrowth:-900};
  writeFileSync(path,JSON.stringify(c));
  assert.throws(() => clientTable({...c,private:1}),/Invalid/);
  assert.match(run('--client'),/Operator-reported client/);
  assert.match(run('--client'),/Client\s+131072\s+0\s+-\s+-\s+8300\s+-900/);
  assert.throws(() => run(),/Invalid qualification input/);
  const capabilities = {...c.capabilities,wasmTailCalls:false};
  for (const key of ['presentation','audioSchedule','fence']) delete capabilities[key];
  const probe = {version:1,probe:true,capabilities};
  writeFileSync(path,JSON.stringify(probe));
  const flags = run('--client');
  assert.match(flags,/capabilities only/);
  assert.match(flags,/Secure\s+WebGL2\s+Offscreen\s+JSPI\s+WebGPU\s+SAB\s+Isolated\s+SIMD\s+Threads\s+Joint\s+Tail calls/);
  assert.doesNotMatch(flags,/Window|Guest s|Wasm bytes|Fence|Paired/);
  assert.throws(() => run(),/Invalid qualification input/);
  writeFileSync(path,JSON.stringify({...probe,private:1}));
  assert.throws(() => run('--client'),/Invalid qualification input/);
  writeFileSync(path,JSON.stringify(records()));
  assert.match(run(),/Paired performance/);
  assert.throws(() => run('--client'),/Invalid qualification input/);
  writeFileSync(path,'private');
  assert.throws(() => run(),{message:'Invalid qualification input. Expected FILE.json or --client FILE.json.'});
});
