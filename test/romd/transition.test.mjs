// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {producerKeys} from '../audio-restore.mjs';
import {observeRefillTrace} from '../refill-trace.mjs';
import {beginTransition,transitionReport} from './transition.mjs';

function example() {
  const from = 10_000_000;
  const display = {from,to:from+200, tasks:[{at:from+20,ms:70}],
    frames:['new','repeat','new'].map((kind,i) => ({kind,at:from+[10,80,135][i]}))};
  const fields = [20,120,137].map((offset,i) => ({at:from+offset,ticks:8100000*i,vi:300+i}));
  const trace = {scanouts:{from:from+1,to:from+140,fields},
    steering:{deadline:from+60,before:from+62,after:from+63},
    samples:Array.from({length:7},(_,i) => ({from:from+25*i,to:from+25*i,audio:8+i*.025,
      values:producerKeys.map(() => (0xfffffffe+i) >>> 0),
      progress:{reads:i,readUs:i*100,cpuWaits:i,cpuWaitUs:2**32+i*200,transfers:i*1000,
        deferredUs:3*i,deferredBehindUs:i,immediateUs:4*i,immediateBehindUs:0}})),
    intervals:[{at:7.95,end:8.02},{at:8.12,end:8.2}],end:8.15,
    events:{polls:[8.001],submissions:[8.002],frames:[8.01,8.10,8.13],fences:[],
      timers:[8.025,8.05,8.075,8.10].map(at =>
        ({at,polls:1,submissions:1,remaining:0,scheduled:0}))}};
  return {trace,display};
}

test('transition reports bound audio, VI, producer work and presentation without sharing clock epochs',() => {
  const {trace,display} = example();
  const gaps = [];
  const row = transitionReport(trace,display,gap => gaps.push(gap));
  assert.deepEqual(gaps,[{from:display.from+20,to:display.from+120,
    fresh:{from:display.from+10,to:display.from+135}}]);
  assert.equal(row.fields,3);
  assert.equal(row.stalls,1);
  assert.equal(row.audio.emptyNoPollMs,75);
  assert.equal(row.longestVi.startMs,20);
  assert.equal(row.longestVi.durationMs,100);
  assert.equal(row.longestVi.guestMs,16.67);
  assert.equal(row.longestVi.overlappingTasks,1);
  assert.equal(row.longestVi.fresh,0);
  assert.equal(row.longestVi.repeats,1);
  assert.equal(row.longestVi.workInside.texLoads,3);
  assert.equal(row.longestVi.workInside.cpuWaitUs,600);
  assert.equal(row.longestVi.workInside.transfers,3000);
  assert.equal(row.longestVi.workIncludingEdges.immediateUs,20);
  assert.equal(row.longestVi.workInside.minSpanMs,75);
  assert.equal(row.longestOverlapMs,100);
  assert.equal(row.longestVi.workIncludingEdges.texLoads,5);
  assert.deepEqual(row.longestFresh,{startMs:10,durationMs:125,complete:true});
  assert.deepEqual(row.steering,{deadlineMs:60,beforeMs:62,afterMs:63,priorVi:300,nextVi:301});
  assert.deepEqual(row.largestGap,{durationMs:100,outerStartMs:0,outerEndMs:125,
    innerStartMs:25,innerEndMs:100,timers:4,emptyTimers:4,polls:0,submissions:0,frames:1,maxFrameMs:90});
  assert(!JSON.stringify(row).includes(String(display.from)));
});

test('unrounded fresh hold can miss the peak VI and steering brackets exclude clock ties',() => {
  const {trace,display} = example();
  const from = display.from;
  display.frames = [10,55,100,120.002,180.004].map(n => ({kind:'new',at:from+n}));
  trace.steering = {deadline:from+115,before:from+120,after:from+137};
  let observed;
  const row = transitionReport(trace,display,gap => observed = gap);
  assert.deepEqual(observed.fresh,{from:from+120.002,to:from+180.004});
  assert.equal(row.longestOverlapMs,0);
  assert.deepEqual(row.longestFresh,{startMs:120,durationMs:60,complete:true});
  assert.deepEqual(row.steering,{deadlineMs:115,beforeMs:120,afterMs:137,priorVi:300,nextVi:null});
});

test('a window edge or unknown picture never yields a complete fresh interval',() => {
  for (const edit of [frames => frames.shift(), frames => frames.pop(),
    frames => { frames[1].kind = 'unknown'; }]) {
    const {trace,display} = example();
    edit(display.frames);
    let observed;
    const row = transitionReport(trace,display,gap => observed = gap);
    assert.equal(row.longestFresh.complete,false);
    assert.equal(observed.fresh,null);
    assert.equal(row.longestVi.durationMs,100);
  }
});

test('continuous schedule, missing task observer and unbracketed counters stay distinct',() => {
  const {trace,display} = example();
  trace.events.frames.pop();
  assert.equal(transitionReport(trace,display).largestGap.maxFrameMs,null);
  trace.intervals = [{at:7.9,end:9}];
  trace.scanouts.fields[0].at = trace.scanouts.from = display.from;
  delete display.tasks;
  const row = transitionReport(trace,display);
  assert.equal(row.largestGap,null);
  assert.equal(row.longestVi.overlappingTasks,null);
  assert.equal(row.longestVi.workIncludingEdges,null);
});

test('nonmonotone clocks, skipped fields and stale samples fail closed',() => {
  for (const mutate of [r => ++r.scanouts.fields[1].vi, r => r.samples[2].audio = 7,
    r => r.samples[0].from = 1, r => r.samples[1].values[0] = -1,
    r => r.samples[4].progress.transfers = 1, r => delete r.samples[2].progress.cpuWaitUs,
    r => r.scanouts.fields[2].ticks = 0, r => r.scanouts.fields[1].at = NaN,
    r => delete r.steering, r => r.steering.before = r.steering.after + 1,
    r => r.steering.deadline = r.steering.after, r => r.steering.after = r.scanouts.to+1,
    r => r.steering.before = NaN, r => r.steering.deadline = 0]) {
    const {trace,display} = example();
    mutate(trace);
    assert.throws(() => transitionReport(trace,display), /Inconsistent/);
  }
});

test('steady trace needs no reset or profile call and restores the original OpenAL hooks on failure',() => {
  for (const fail of [true,false]) {
    const source = {id:1,bufQueue:[{id:0}],audioQueue:[],bufsProcessed:0};
    const ctx = {audioCtx:{currentTime:4},sources:{1:source}};
    const poll = () => 42, tick = () => 11, loop = () => {};
    const AL = {currentCtx:ctx,getSourceParam:poll,scheduleContextAudio:tick,QUEUE_INTERVAL:25};
    const heap = new SharedArrayBuffer(128);
    new Uint32Array(heap)[1] = 2;
    let enabled,stopped = false;
    const core = {AL,presentation:{},HEAPU8:new Uint8Array(heap),
      _DolphinWeb_RegionTransfers:() => 100,
      _DolphinWeb_HarnessEfbSyncWord:i => i,
      _DolphinWeb_Loop:loop,_DolphinWeb_Profile:loop,_GetLastLoadedCheckpointGeneration:loop,
      _DolphinWeb_HarnessLoadStatsEnable:n => enabled = n,
      _DolphinWeb_HarnessLoadStats:() => enabled ? 4 : 0,
      _DolphinWeb_HarnessLoadStatsWords:() => producerKeys.length+1};
    const window = {EJS_emulator:{Module:core},
      beginTransitionIo() { this.restoreIo = {read:() => ({reads:2,readUs:100,cpuWaits:0,cpuWaitUs:0})}; },
      endTransitionIo() { assert(stopped); delete this.restoreIo; },
      beginTransitionVi:() => ({
      finish() { if (fail) throw Error('bad generation'); return {}; },
      stop() { stopped = true; }
    })};
    runInNewContext('window.transitionRefill = ' + observeRefillTrace + ';(' + beginTransition + ')(count)',
      {window,count:producerKeys.length,SharedArrayBuffer,performance:{timeOrigin:0,now:() => 1},
        requestAnimationFrame:() => 9,cancelAnimationFrame:() => {},clearTimeout:() => {},setTimeout:() => 7});
    assert.equal(enabled,1);
    assert.equal(AL.getSourceParam('alGetSourcef',1,0x1024),42);
    assert.equal(AL.scheduleContextAudio(ctx),11);
    if (fail) assert.throws(() => window.finishTransition(5,[]),/bad generation/);
    else {
      const steering = {deadline:10,before:11,after:11};
      const result = window.finishTransition(5,[],steering);
      assert.equal(result.steering,steering);
      assert.equal(result.events.timers.length,1);
      assert.equal(result.samples[1].progress.readUs,100);
      assert.equal(result.samples[1].progress.immediateUs,21);
    }
    assert.equal(window.restoreIo,undefined);
    assert(stopped);
    assert.equal(enabled,0);
    assert.equal(window.finishTransition,undefined);
    assert.equal(AL.getSourceParam,poll);
    assert.equal(AL.scheduleContextAudio,tick);
    assert.equal(core._DolphinWeb_Loop,loop);
  }
});
