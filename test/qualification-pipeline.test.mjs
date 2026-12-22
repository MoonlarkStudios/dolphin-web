// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {pictureInterval,readTimeline,taskRange,taskTrace,validatePictureInterval} from './qualification/pipeline.mjs';

function fixture() {
  const report = {elapsedMs:500,worker:{invalidFrames:0,longest:{repeat:3},fresh:{maxEndMs:400,maxMs:300}}};
  const vi = [0,100,190,275,370,450].map((at,id) => ({id:id+1,at}));
  const swaps = [30,150,201,300,400,490].map((at,id) => ({
    at,id:id+1,behind:[0,null,2,0,0,0][id],bytes:null,held:id===2,fresh:[0,1,4,5].includes(id)
  }));
  const copies = [[60,4],[110,5],[200,5],[330,7],[395,7],[420,9]]
    .map(([from,copies]) => ({from,to:from+10,copies}));
  return {data:{vi,swaps,copies},report};
}

function record() {
  const {data,report} = fixture();
  return {report,pipeline:pictureInterval(data,report),position:1,diagnostics:true,
    identity:'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6',
    variant:'release',version:'4.2.3-5',profile:'reference',level:'compatibility',motionEnabled:false,seconds:30};
}

test('a worker gap counts VI outputs and video pulls independently by timestamp',() => {
  const r = record();
  validatePictureInterval(r);
  assert.deepEqual(r.pipeline,{version:1,ms:300,endMs:400,
    vi:{count:3,silentMs:95},swaps:{count:4,silentMs:100},fresh:{count:2,silentMs:250},
    held:1,unknown:1,delayed:1,maxLagMs:50,copies:{min:2,max:5,innerMs:210,outerMs:370}});
});

test('no decisions inside the window and no bracketing samples are separate observations',() => {
  const {data,report} = fixture();
  data.swaps = [data.swaps[0],{...data.swaps[1],at:410}];
  data.copies.shift();
  const result = pictureInterval(data,report);
  assert.deepEqual(result.swaps,{count:0,silentMs:300});
  assert.equal(result.copies,null);
  assert.equal(result.maxLagMs,null);
  data.copies = [{from:60,to:70,copies:12},{from:410,to:420,copies:12}];
  assert.deepEqual(pictureInterval(data,report).copies,{min:0,max:0,innerMs:0,outerMs:360});
});

test('reject torn identities, reversed clocks and counter resets',() => {
  for (const change of [
    d => d.vi[3].id++, d => d.swaps[1].id++,
    d => d.swaps[2].at = 182, d => d.swaps[2].fresh = true,
    d => d.copies[2].copies = 1, d => d.copies[4].to = 500,
    d => d.vi.forEach(r => r.at += 500000),
    d => d.swaps.pop(), d => d.swaps.shift(), d => d.swaps[2].behind = 0
  ]) {
    const {data,report} = fixture();
    change(data);
    assert.throws(() => pictureInterval(data,report),/picture interval/);
  }
});

test('a picture diagnostic cannot qualify as a scored arm, another build or another interval',() => {
  for (const change of [
    r => r.version = '4.2.3-12', r => r.diagnostics = false, r => r.level = 'performance',
    r => r.report.worker.fresh.maxEndMs++, r => r.pipeline.copies.max = 1,
    r => r.pipeline.fresh.count = 4, r => r.pipeline.delayed = 4,
    r => r.pipeline.vi.silentMs = 0, r => r.pipeline.swaps.silentMs = 298,
    r => r.identity = 'a'.repeat(64), r => r.pipeline.delayed = 0
  ]) {
    const r = record();
    change(r);
    assert.throws(() => validatePictureInterval(r),/picture interval/);
  }
});

test('absolute clocks stay in the page',() => {
  const {data} = fixture();
  const {vi,swaps,copies} = structuredClone(data);
  const origin = 1700000000000;
  for (const row of [...vi,...swaps]) row.at += origin;
  for (const row of copies) { row.from += origin; row.to += origin; }
  const view = {performance:{timeOrigin:origin-2500},dolphinRings:{start:2500,read:() => ({vi,swaps})},
    dolphinCopies:{read:() => copies}};
  assert.deepEqual(Function('window','return ('+readTimeline.toString()+')()')(view),data);
});

test('task clock incorporates the whole reset round trip and rejects a changed clock',() => {
  let now = 125;
  const capture = taskTrace(() => now/2,100,120,() => now++);
  now = 155;
  const trace = capture.finish();
  capture.stop();
  assert.deepEqual(trace,{uncertaintyMs:20,points:[
    {from:5,to:26,cpu:63},{from:35,to:56,cpu:78}]});
  assert.equal(taskRange(trace,10,40),null);
  const points = [10,30,50,70,90].map(from => ({from,to:from+8,cpu:from/2}));
  const run = () => taskRange({points,uncertaintyMs:8},25,73);
  assert.deepEqual(run(),{minMs:10,maxMs:40,uncertaintyMs:8});
  points[2].cpu = null;
  assert.equal(run(),null);
  points[2].cpu = 3;
  assert.throws(run);
});

test('bound work increments in the gap and preceding interval and reject counter resets',() => {
  const {data,report} = fixture();
  const keys = ['cpuSleepUs','gpuWorkUs','flushWaitUs','consumerWaitUs','guestTicks','presentSleepUs',
    'textures','decodeUs','uploadUs','shaders','pipelines','pipelineUs','glslangUs','nagaUs'];
  report.worker.fresh.maxMs = 110;
  data.copies.splice(3,0,{from:280,to:290,copies:6});
  for (const row of data.copies) row.work = Object.fromEntries(keys.map(key => [key,row.copies*10]));
  const pipeline = pictureInterval(data,report);
  validatePictureInterval({...record(),report,pipeline});
  assert.deepEqual(pipeline.copies.work.pipelineUs,[0,30]);
  // The read at 280–290 ms is entirely inside. Only the 330 ms
  // read starts at or after the end of the preceding interval.
  assert.deepEqual(pipeline.preceding.work.shaders,[10,20]);
  pipeline.copies.work.shaders.reverse();
  assert.throws(() => validatePictureInterval({...record(),report,pipeline}));
  data.copies[3].work.guestTicks = 0;
  assert.throws(() => pictureInterval(data,report));
});

test('storage wait observations and optional task coverage replay independently',() => {
  const {data,report} = fixture();
  const keys = ['cpuSleepUs','gpuWorkUs','flushWaitUs','consumerWaitUs','guestTicks','presentSleepUs',
    'textures','decodeUs','uploadUs','shaders','pipelines','pipelineUs','glslangUs','nagaUs',
    'discReads','discReadUs','discWaits','discWaitUs','efbWaitUs'];
  for (const s of data.copies) s.work = Object.fromEntries(keys.map(k => [k,s.copies]));
  const points = data.copies.map(({from,to,copies}) => ({from,to,cpu:copies*10}));
  const pipeline = pictureInterval(data,report,{points,uncertaintyMs:7});
  assert.equal(pipeline.version,3);
  assert.deepEqual(pipeline.copies.work.discWaitUs,[2,5]);
  assert.deepEqual(pipeline.copies.cpu,{minMs:20,maxMs:50,uncertaintyMs:7});
  validatePictureInterval({...record(),report,pipeline});
  pipeline.copies.cpu.maxMs = 10;
  assert.throws(() => validatePictureInterval({...record(),report,pipeline}));
  pipeline.copies.cpu = null;
  validatePictureInterval({...record(),report,pipeline});
  delete pipeline.copies.work.discReads;
  assert.throws(() => validatePictureInterval({...record(),report,pipeline}));
});
