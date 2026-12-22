// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {installObserver} from './qualification/observe/index.mjs';
import {clientScript,readClient,validateClient} from './qualification/observe/devtools.mjs';

// Use only the serialized callback. Playwright does not copy imports or
// module state into a newly created player frame.
function player() {
  let at = 0, next, observer, overlay;
  const audio = {state:'running',currentTime:0};
  class Scheduled {
    stop(when) { this.stopped = when; }
  }
  class Source extends Scheduled {
    constructor(duration=1) {
      super();
      this.context = audio;
      this.buffer = {duration};
      this.playbackRate = {value:1};
    }
    start(...args) { this.args = args; return 17; }
  }
  const display = {isConnected:true,width:640,height:480};
  const pixels = new Uint8ClampedArray(80*60*4);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  class Surface {
    getContext() {
      return {clearRect() {},drawImage(canvas) { assert.equal(canvas,display); },
        getImageData:() => ({data:pixels.slice()})};
    }
  }
  const stats = {active:true,epoch:0,direct:true,dropped:2};
  const presentation = {stats,observe(fn) {
    if (observer) throw Error('active listener');
    observer = fn;
    return () => { observer = undefined; };
  }};
  let fences = 0, pad = 0;
  const core = {presentation,canvas:{},HEAPU8:new Uint8Array(64),AL:{currentCtx:{audioCtx:audio}},
    _DolphinWeb_SyncField() { ++fences; return 1; },
    _GetCoreTicksHigh:() => Math.floor(at*486000/2**32), _GetCoreTicksLow:() => at*486000 | 0,
    _GetFrame:() => Math.floor(at*0.03),
    _GetVideoStats:() => 1, UTF8ToString:() => 'private-name buttons:1beef stick:'+pad+',128',
    dolphinRegions:() => ({state:'ready',modules:3,chained:at,extra:'private-name'})};
  const e = {Module:core,started:true,paused:false,canvas:display};
  const document = Object.assign(new EventTarget(),{hidden:false,body:{append(n) { overlay = n; }},
    createElement:() => ({style:{},setAttribute() {},remove() { overlay = undefined; }})});
  const window = Object.assign(new EventTarget(),{document,location:{origin:'https://player.invalid'},
    EJS_emulator:e,AudioBufferSourceNode:Source,OffscreenCanvas:Surface,
    navigator:{gpu:{}},WebAssembly:{Suspending:Function,validate:WebAssembly.validate},crossOriginIsolated:true,
    performance:{timeOrigin:100000,now:() => at,memory:{usedJSHeapSize:1024}},
    requestAnimationFrame:fn => { next = fn; return 1; },cancelAnimationFrame:() => { next = undefined; }});
  return {window,e,core,stats,audio,Source,pixels,document,
    install:options => runInNewContext('('+installObserver.toString()+')(options)',{window,options}),
    get api() { return window.dolphinQualification; },
    get active() { return !!observer || !!next || !!overlay; },
    get panel() { return overlay?.textContent; },
    get fences() { return fences; },
    tick(n) { at=n; next(); }, tag(kind,n=at) { observer(kind,100000+n); }, move() { ++pad; }};
}
const close = (n,v) => assert.ok(Math.abs(n-v)<0.001);

test('diagnostic boundaries reuse each field fence without exporting guest clocks to observers',() => {
  const p = player();
  p.install({origin:p.window.location.origin});
  p.core._GetLastLoadedCheckpointGeneration = () => 7;
  p.tick(200);
  const first = p.api.fence(true);
  assert.equal(first.boundary.ticks,200*486000);
  assert.equal(first.boundary.atMs,200);
  assert.equal(first.boundary.generation,7);
  assert.equal(p.api.sample().boundary,undefined);
  assert.equal(p.api.fence().boundary,undefined);
  assert.equal(p.fences,2);
  p.api.stop();
});

test('a local clock callback uses the latest reset and never enters the portable report',() => {
  const p = player();
  p.install({origin:p.window.location.origin});
  const observed = [];
  for (const start of [10,2510]) {
    p.tick(start);
    p.api.reset();
    p.tick(start+7);
    const view = p.api.fence(t => observed.push(t));
    assert.equal(view.elapsedMs,7);
    assert.equal(view.boundary,undefined);
  }
  assert.deepEqual(observed,[10,2510]);
  assert.equal(p.fences,2);
  p.api.stop();
});

test('injection stays scoped, self-contained and removable before boot', () => {
  const p = player(), start = p.Source.prototype.start;
  delete p.window.EJS_emulator;
  assert.equal(p.install({origin:'https://portal.invalid'}),null);
  assert.ok(!p.active);
  assert.equal(p.Source.prototype.start,start);
  const initial = p.install({origin:p.window.location.origin,overlay:true});
  assert.equal(initial.audio,null);
  assert.equal(initial.worker,null);
  assert.equal(initial.guest,null);
  assert.ok(initial.capabilities.webgpu && initial.capabilities.jspi);
  assert.equal(initial.capabilities.wasmTailCalls,true);
  assert.ok(initial.capabilities.wasmSimd && initial.capabilities.wasmThreads && initial.capabilities.wasmSimdThreads);
  assert.throws(() => p.install(), /already installed/);
  p.window.EJS_emulator = p.e;
  p.tick(100);
  assert.match(p.panel,/fresh XFB/);
  assert.equal(p.api.sample().audio.valid,true);
  p.window.dispatchEvent(new Event('pagehide'));
  assert.equal(p.Source.prototype.start,start);
  assert.equal(Object.hasOwn(p.Source.prototype,'stop'),false);
  assert.ok(!p.active && !p.api);
});

test('worker XFB tags, actual callback gaps and picture changes remain distinct', () => {
  const p = player();
  p.install({motion:true});
  for (const at of [10,20,40,100]) p.tick(at);
  p.tag('new',10);
  p.tag('repeat',30);
  p.tag('new',50);
  p.tag('older',60);
  p.tag('unknown',70);
  p.stats.dropped++;
  const {worker,raf} = p.api.sample();
  assert.equal(worker.new,2);
  assert.equal(worker.dropped,1);
  assert.equal(worker.fresh.p50Ms,40);
  assert.equal(worker.fresh.hz,20);
  assert.equal(worker.fresh.ageMs,50);
  assert.equal(worker.fresh.maxEndMs,50);
  assert.equal(raf.maxEndMs,100);
  assert.equal(raf.frames,4);
  assert.equal(raf.p50Ms,20);
  assert.equal(raf.p99Ms,60);
  assert.equal(raf.over50Ms,1);
  p.tick(1010);
  assert.equal(p.api.sample().motion.unchangedMs,1000);
  for (let i=0;i<8;i++) p.pixels[i*4] = 7;
  p.tick(2010);
  const {motion} = p.api.sample();
  assert.equal(motion.samples,3);
  assert.equal(motion.changes,1);
  assert.equal(motion.unchangedMs,0);
  assert.equal(motion.maxUnchangedMs,1000);
  p.api.reset();
  p.tag('new',120);
  assert.equal(p.api.sample().worker.new,0);
  for(let i=0;i<4600;i++) p.tick(2100+i);
  assert.equal(p.api.stop().raf.intervals,4096);
  assert.ok(!p.active);
});

test('long tasks retain only in-window aggregate timings and release the listener', () => {
  const p = player();
  let callback, disconnected = false, pending = [];
  p.window.PerformanceObserver = class {
    static supportedEntryTypes = ['longtask'];
    constructor(f) { callback = f; }
    observe(options) { assert.equal(options.type,'longtask'); }
    takeRecords() { return pending.splice(0); }
    disconnect() { disconnected = true; }
  };
  p.install();
  p.tick(40);
  p.api.reset();
  p.tick(400);
  callback({getEntries:() => [
    {startTime:10,duration:100}, {startTime:60,duration:90,attribution:'private'},
    {startTime:215,duration:49}
  ]});
  pending.push({startTime:240,duration:100});
  const r = p.api.sample();
  assert.equal(r.longTasks.count,2);
  assert.equal(r.longTasks.totalMs,190);
  assert.equal(r.longTasks.maxMs,100);
  assert.equal(r.longTasks.maxEndMs,300);
  assert.ok(!JSON.stringify(r).includes('private'));
  assert.equal(p.api.sample().longTasks.count,2);
  assert.equal(p.api.reset().longTasks.count,0);
  assert.equal(p.api.stop().longTasks.maxEndMs,null);
  assert.ok(disconnected);
});

test('without worker tags the observer never mistakes rAF or pixels for new frames', () => {
  const p = player();
  p.core.presentation.observe = () => { throw Error('private-name'); };
  p.install({motion:true});
  p.pixels.fill(0);
  p.tick(100);
  const r = p.api.sample();
  assert.equal(r.worker,null);
  assert.equal(r.capabilities.presentation,false);
  assert.equal(r.motion.transparent,1);
  assert.equal(r.motion.failed,false);
  assert.equal(r.motion.samples,0);
  assert.equal(r.raf.frames,1);
  p.pixels.fill(255);
  p.tick(1100);
  assert.equal(p.api.stop().motion.samples,1);
  assert.equal(p.fences,0);
});

test('unavailable readback leaves fresh frame timing usable', () => {
  const p = player();
  delete p.window.OffscreenCanvas;
  p.install({motion:true});
  p.tick(5);
  p.tag('new');
  const r = p.api.stop();
  assert.equal(r.worker.new,1);
  assert.equal(r.motion.failed,true);
  assert.equal(r.motion.samples,0);
});

test('guest ticks and SI reads are fenced, reset invalidates stale progress and output is aggregate', () => {
  const p = player();
  p.install();
  p.tick(5);
  p.window.dispatchEvent(Object.assign(new Event('keydown'),{key:'private-name'}));
  p.api.sample();
  assert.equal(p.fences,0);
  assert.equal(p.api.fence().guest.speedPercent,null);
  p.move();
  p.tick(10005);
  p.core.HEAPU8 = new Uint8Array(128);
  p.window.performance.memory.usedJSHeapSize += 17;
  const r = p.api.fence();
  assert.equal(p.fences,2);
  assert.equal(r.guest.speedPercent,100);
  assert.equal(r.guest.xfbOutputs,300);
  assert.equal(r.guest.inputChanges,1);
  assert.equal(r.input.keyDown,1);
  assert.equal(r.memory.wasmGrowth,64);
  assert.equal(r.memory.jsGrowth,17);
  assert.equal(r.regions.modules,3);
  assert.doesNotMatch(JSON.stringify(r),/private-name|1beef|stick|player.invalid/);
  p.stats.epoch++;
  assert.equal(p.api.sample().guest,null);
  assert.equal(p.api.reset().input.keyDown,0);
  p.core._DolphinWeb_SyncField = () => 0;
  assert.equal(p.api.fence().fenceFailures,1);
  p.api.stop();
});

function packet(p,length,sampleRate) {
  const node = new p.Source(length/sampleRate);
  Object.assign(node.buffer,{length,sampleRate});
  return node;
}

test('uses actual 44.1 kHz packets and the existing 48 kHz context readings, including inside start',() => {
  const p = player();
  let time = 0, reads = 0;
  p.audio.sampleRate = 48000;
  Object.defineProperty(p.audio,'currentTime',{get() { ++reads; return time; }});
  p.Source.prototype.start = function() { time = 1536/48000; };
  const initial = p.install().audio.packetClock;
  assert.deepEqual({...initial},{fixed:null,sourceFrames:null,sourceRate:null,
    contextRate:48000,advanceGcdFrames:null,advances:0});
  const prior = reads;
  time = 512/48000;
  packet(p,256,44100).start();
  packet(p,256,44100).start(1,0,256/44100);
  const clock = p.api.sample().audio.packetClock;
  assert.equal(reads-prior,5); // Two existing timestamps per start plus one sample.
  assert.deepEqual({...clock},{fixed:true,sourceFrames:256,sourceRate:44100,
    contextRate:48000,advanceGcdFrames:512,advances:2});
  time = 1792/48000;
  assert.equal(p.api.sample().audio.packetClock.advanceGcdFrames,256);
  assert.equal(p.api.stop().audio.packetClock.advances,3);
});

test('a similar interior gap does not determine source size, source rate or the context clock',() => {
  const p = player();
  p.audio.sampleRate = 44100;
  p.install();
  packet(p,192,32000).start();
  packet(p,192,32000).start(192/32000+0.0043537);
  p.audio.currentTime = 1024/44100;
  const audio = p.api.stop().audio;
  assert.equal(audio.near435,1);
  close(audio.firstNear435.gapMs,4.3537);
  assert.deepEqual({...audio.packetClock},{fixed:true,sourceFrames:192,sourceRate:32000,
    contextRate:44100,advanceGcdFrames:1024,advances:1});
});

test('mixed, partial, clipped and non-unity packets suppress the fixed source until reset',() => {
  for (const vary of [
    p => packet(p,512,44100).start(),
    p => packet(p,256,48000).start(),
    p => packet(p,256,44100).start(0,0.001),
    p => packet(p,256,44100).start(0,0,0.001),
    p => { const n = packet(p,256,44100); n.playbackRate.value = 2; n.start(); },
    p => { const n = packet(p,256,44100); n.start(); n.stop(0.001); }
  ]) {
    const p = player();
    p.audio.sampleRate = 48000;
    p.install();
    const pending = packet(p,256,44100);
    pending.start(1);
    vary(p);
    packet(p,256,44100).start();
    p.audio.currentTime = 128/48000;
    assert.deepEqual({...p.api.sample().audio.packetClock},{fixed:false,sourceFrames:null,sourceRate:null,
      contextRate:48000,advanceGcdFrames:128,advances:1});
    assert.equal(p.api.reset().audio.packetClock.fixed,null);
    packet(p,512,32000).start();
    pending.stop(); // The earlier window retains its own source metadata.
    assert.deepEqual({...p.api.stop().audio.packetClock},{fixed:true,sourceFrames:512,sourceRate:32000,
      contextRate:48000,advanceGcdFrames:null,advances:0});
  }
});

test('missing metadata, unsafe or changing clocks and invalid schedules never imply a packet clock',() => {
  const p = player();
  p.install();
  new p.Source().start();
  packet(p,256,44100).start();
  assert.deepEqual({...p.api.sample().audio.packetClock},{fixed:null,sourceFrames:null,sourceRate:null,
    contextRate:null,advanceGcdFrames:null,advances:null});
  p.audio.sampleRate = 48000;
  p.api.reset();
  packet(p,256,44100).start();
  p.audio.currentTime = 128.25/48000;
  assert.equal(p.api.sample().audio.packetClock.advances,null);
  p.audio.currentTime += 128/48000;
  assert.equal(p.api.sample().audio.packetClock.advanceGcdFrames,null);
  p.audio.sampleRate = 32000;
  assert.equal(p.api.sample().audio.packetClock.contextRate,null);
  assert.equal(p.api.sample().audio.packetClock.fixed,true);
  p.api.reset();
  const bad = packet(p,256,44100);
  bad.buffer.length++;
  bad.start();
  assert.equal(p.api.sample().audio.packetClock.fixed,null);
  p.audio.currentTime = 0;
  assert.equal(p.api.sample().audio.packetClock,null);
  p.api.reset();
  p.core.AL.currentCtx.audioCtx = {state:'running',sampleRate:44100,currentTime:2};
  assert.equal(p.api.stop().audio.packetClock,null);
});

test('counts only complete 4.35 ms holes and joins partial observations', () => {
  const p = player();
  p.install();
  new p.Source(0.01).start(0.00435);
  new p.Source(0.01).start(0.0187);
  p.audio.currentTime = 0.016;
  assert.equal(p.api.sample().audio.near435,0);
  p.audio.currentTime = 0.03305;
  const audio = p.api.sample().audio;
  assert.equal(audio.near435,1);
  assert.equal(audio.interiorGaps,1);
  close(audio.firstNear435.gapMs,4.35);
  close(audio.firstNear435.endMs,18.7);
  close(audio.firstNear435.beforeMs,-14.35);
  close(audio.firstNear435.afterMs,-14.35);
  assert.deepEqual(audio.firstNear435,audio.largestInterior);
  close(audio.uncoveredMs,13.05);
  p.audio.currentTime = 0.05;
  close(p.api.sample().audio.worstEndMs,50);
  assert.equal(p.api.reset().audio.worstEndMs,null);
  assert.equal(p.api.reset().audio.interiorGaps,0);
  assert.equal(p.api.sample().audio.firstNear435,null);
  p.api.stop();
});

test('audio distinguishes late scheduling from a clock step during start and retains the first match', () => {
  const p = player();
  p.Source.prototype.start = function() { p.audio.currentTime += this.step ?? 0; };
  p.install();
  new p.Source(0.01).start();
  p.audio.currentTime = 0.01435;
  new p.Source(0.01).start();
  p.audio.currentTime = 0.023;
  const next = new p.Source(0.01);
  next.step = 0.021;
  next.start();
  p.audio.currentTime = 0.05835;
  new p.Source(0.01).start();
  p.audio.currentTime = 0.061;
  const {largestInterior:large,firstNear435:small,near435} = p.api.sample().audio;
  assert.equal(near435,2);
  close(large.gapMs,19.65);
  close(large.beforeMs,-1.35);
  close(large.afterMs,19.65);
  close(small.beforeMs,4.35);
  close(small.afterMs,4.35);
  close(small.endMs,14.35);
  p.core.AL.currentCtx.audioCtx = {state:'running',currentTime:4};
  assert.equal(p.api.stop().audio.largestInterior,null);
});

test('audio merges overlaps, clips early stops and preserves pending tails across resets', () => {
  const p = player();
  p.install();
  const first = new p.Source(), second = new p.Source(), third = new p.Source();
  assert.equal(first.start(0.1,0,0.4),17);
  assert.deepEqual(first.args,[0.1,0,0.4]);
  second.start(0.3);
  second.stop(0.6);
  assert.equal(second.stopped,0.6);
  third.start(0.8);
  p.audio.currentTime = 0.7;
  close(p.api.sample().audio.uncoveredMs,200);
  p.audio.currentTime = 1;
  const r = p.api.sample().audio;
  assert.equal(r.buffers,3);
  close(r.uncoveredMs,300);
  close(r.worstGapMs,200);
  p.api.reset();
  p.audio.currentTime = 2;
  close(p.api.sample().audio.uncoveredMs,200);
  p.core.AL.currentCtx.audioCtx = {state:'running',currentTime:4};
  assert.equal(p.api.sample().audio.valid,false);
  assert.equal(p.api.stop().audio.uncoveredMs,null);
});

test('p99.9 uses the nearest rank independently for callbacks and fresh submissions', () => {
  const p = player();
  p.install();
  let at = 1;
  for (let i = 0; i <= 1000; ++i) {
    at += i < 999 ? 10 : i === 999 ? 25 : 40;
    p.tick(at);
    p.tag('new');
  }
  const r = p.api.stop();
  for (const c of [r.raf,r.worker.fresh]) {
    assert.equal(c.p99Ms,10);
    assert.equal(c.p999Ms,25);
    assert.equal(c.maxMs,40);
  }
});

function portable(p) {
  runInNewContext(clientScript(),{window:p.window});
  return p.window.dolphinClient;
}

test('renderer traffic and faint RGB differences survive portable projection without pixel or device data',() => {
  const p = player(), d = portable(p);
  Object.assign(p.stats,{draws:123,presents:40,missPipe:7,missBg:6,skipDraw:5,adapter:'private-name'});
  d.start({motion:true});
  p.tick(10);
  p.pixels[0] = 1;
  p.tick(1010);
  p.pixels[0] = 30;
  p.tick(2010);
  p.tick(3010);
  for (let i=0;i<8;i++) p.pixels[i*4] = 60;
  p.tick(4010);
  Object.assign(p.stats,{draws:4123,presents:260,missPipe:7,missBg:7,skipDraw:7});
  p.tag('new');
  const r = validateClient(d.stop());
  assert.deepEqual(r.worker.render,{draws:4000,presents:220,missPipe:0,missBg:1,skipDraw:2});
  assert.equal(r.motion.samples,5);
  assert.equal(r.motion.changes,1);
  assert.equal(r.motion.belowThreshold,2);
  assert.doesNotMatch(JSON.stringify(r),/private-name|pixels|adapter/);
  for (const edit of [
    x => x.worker.render.draws = -1, x => delete x.worker.render.presents,
    x => x.worker.render.adapter = 'private-name', x => x.motion.belowThreshold = 4
  ]) {
    const bad = structuredClone(r);
    edit(bad);
    assert.throws(() => validateClient(bad),/Invalid/);
  }
  delete r.worker.render;
  delete r.motion.belowThreshold;
  assert.deepEqual(validateClient(r),r);
});

test('renderer deltas require matching counters across a single active timeline',() => {
  const p = player();
  p.install();
  Object.assign(p.stats,{draws:123,presents:40,missPipe:7,missBg:6,skipDraw:5});
  assert.equal(p.api.sample().worker.render,null);
  p.api.reset();
  p.stats.draws--;
  assert.equal(p.api.sample().worker.render,null);
  p.api.reset();
  p.stats.draws++;
  assert.equal(p.api.sample().worker.render.draws,1);
  p.stats.epoch++;
  assert.equal(p.api.stop().worker.render,null);
});

test('the first longest fresh gap brackets renderer work, repeats and message delay without extra fences',() => {
  const p = player();
  Object.assign(p.stats,{draws:123,presents:40,missPipe:7,missBg:6,skipDraw:5});
  p.install();
  p.tick(100);
  p.tag('new',5);
  p.tag('new',15);
  p.stats.draws += 120;
  p.stats.presents += 4;
  p.stats.missPipe++;
  p.stats.skipDraw += 2;
  p.stats.dropped += 3;
  p.tag('repeat',33);
  p.tag('older',44);
  p.tag('repeat',58);
  p.tag('new',65);
  p.tick(120);
  p.stats.draws++;
  p.tag('new',115);
  const {worker} = p.api.sample();
  assert.equal(worker.fresh.maxMs,50);
  assert.equal(worker.fresh.maxEndMs,65);
  assert.deepEqual({...worker.longest},{draws:120,presents:4,missPipe:1,missBg:0,skipDraw:2,
    dropped:3,repeat:2,older:1,unknown:0,startDeliveryMs:85,endDeliveryMs:35});
  p.tag('new',110);
  assert.equal(p.api.sample().worker.longest,null);
  p.api.reset();
  p.tag('new',115);
  p.tag('new',120);
  assert.equal(p.api.sample().worker.longest,null);
  p.tick(200);
  p.stats.missBg--;
  p.tag('new');
  assert.equal(p.api.stop().worker.longest,null);
  assert.equal(p.fences,0);
});

test('capability probe requires no player, DOM, clock or browser hooks', () => {
  const blocked = () => { throw Error('private-name'); };
  const window = {navigator:{get gpu() { return blocked(); }}};
  for (const key of ['document','EJS_emulator','performance','location','AudioBufferSourceNode','WebAssembly'])
    Object.defineProperty(window,key,{get:blocked});
  const report = validateClient(portable({window}).probe());
  assert.deepEqual(report,{version:1,probe:true,capabilities:{
    secureContext:false,crossOriginIsolated:false,sharedArrayBuffer:false,webgpu:false,
    jspi:false,webgl2:false,offscreen:false,wasmSimd:false,wasmThreads:false,wasmSimdThreads:false,
    wasmTailCalls:false
  }});
  assert.equal(window.dolphinQualification,undefined);
});

test('probe shares gameplay feature checks without disturbing a live observation', () => {
  const p = player(), d = portable(p), start = p.Source.prototype.start;
  Object.assign(p.window,{isSecureContext:true,SharedArrayBuffer:Function,WebGL2RenderingContext:Function,
    HTMLCanvasElement:class { transferControlToOffscreen() {} }});
  const first = validateClient(d.probe());
  assert.ok(Object.values(first.capabilities).every(v => v === true));
  assert.equal(p.Source.prototype.start,start);
  assert.ok(!p.active && !p.api);
  const playback = d.start();
  for (const [name,value] of Object.entries(first.capabilities)) assert.equal(playback.capabilities[name],value);
  p.tick(5);
  assert.deepEqual(validateClient(d.probe()),first);
  p.tick(10);
  assert.equal(validateClient(d.stop()).raf.frames,2);
  assert.equal(p.fences,0);
  for (const mutate of [
    x => delete x.capabilities.wasmTailCalls,
    x => x.capabilities.webgpu = 1,
    x => x.capabilities.fence = true,
    x => x.page = 'private-name',
    x => x.complete = true,
    x => x.guest = {},
    x => x.version++
  ]) {
    const bad = structuredClone(first);
    mutate(bad);
    assert.throws(() => validateClient(bad),/Invalid client observation/);
  }
});

test('portable observer starts and stops explicitly and exports only aggregate evidence', () => {
  const p = player(), d = portable(p);
  p.audio.sampleRate = 48000;
  assert.ok(!p.active);
  p.document.hidden = true;
  assert.throws(() => d.start(),/visible/);
  p.document.hidden = false;
  d.start({overlay:true,motion:true,sync:true});
  assert.throws(() => d.start(),/active/);
  p.tick(5);
  assert.ok(p.panel);
  d.reset();
  packet(p,256,44100).start();
  assert.equal(p.api.sample().audio.packetClock.fixed,true);
  assert.equal(d.sample().audio.packetClock,undefined);
  p.tick(10);
  p.tag('new');
  assert.throws(() => validateClient(d.sample()),/Invalid/);
  p.move();
  p.tick(10005);
  p.tag('new');
  const r = validateClient(d.stop());
  assert.equal(r.audio.packetClock,undefined);
  assert.equal(p.fences,3);
  assert.equal(r.guest.fences,2);
  assert.equal(r.worker.fresh.p999Ms,9995);
  assert.equal(r.guest.speedPercent,100);
  assert.equal(r.guest.inputChanges,1);
  assert.ok(!p.active);
  assert.throws(() => d.stop(),/active/);
  assert.doesNotMatch(JSON.stringify(r),/private-name|1beef|stick|player.invalid/);
  function numeric(value) {
    for (const v of Object.values(value)) {
      if (v && typeof v === 'object') numeric(v);
      else assert.ok(typeof v === 'boolean' || Number.isFinite(v));
    }
  }
  numeric(r);
});

test('release without guest exports or frame diagnostics remains passive and locally reportable', () => {
  for (const missing of ['_DolphinWeb_SyncField','_GetCoreTicksHigh','_GetCoreTicksLow','_GetFrame']) {
    const p = player(), d = portable(p);
    delete p.core[missing];
    delete p.core.presentation.observe;
    delete p.window.WebAssembly.validate;
    const start = d.start({sync:true});
    assert.equal(start.capabilities.wasmTailCalls,false);
    assert.ok(!start.capabilities.wasmSimd && !start.capabilities.wasmThreads && !start.capabilities.wasmSimdThreads);
    assert.equal(start.capabilities.fence,false);
    d.reset();
    p.tick(100);
    const r = validateClient(d.stop());
    assert.equal(r.fenceFailures,0);
    assert.equal(p.fences,0);
    assert.equal(r.guest,undefined);
    assert.equal(r.worker,undefined);
    assert.equal(r.raf.frames,1);
  }
});

test('portable files reject incomplete, inconsistent and identifying fields without echoing data', t => {
  const p = player(), d = portable(p);
  d.start({sync:true});
  p.tick(10);
  p.tag('new');
  p.tick(30);
  p.tag('new');
  const r = validateClient(d.stop());
  const dir = mkdtempSync(join(tmpdir(),'observer-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'private-name');
  writeFileSync(file,JSON.stringify(r));
  assert.deepEqual(readClient(file),r);
  for (const mutate of [
    x => x.complete = false,
    x => x.capabilities.unexpected = 1,
    x => x.worker.new = 3,
    x => delete x.guest,
    x => x.guest.speedPercent++,
    x => x.guest.fences = 1,
    x => x.input.keyDown = 'private-name',
    x => x.raf.p999Ms = 0,
    x => x.worker.fresh.maxEndMs = 1000,
    x => x.audio.worstEndMs = 15,
    x => x.audio.packetClock = {},
    x => x.longTasks = {count:1,maxMs:90,totalMs:90,maxEndMs:100},
    x => x.raf.hz = Infinity,
    x => delete x.raf.intervals,
    x => x.audio.buffers = -1,
    x => x.regions.modules = null
  ]) {
    const bad = structuredClone(r);
    mutate(bad);
    assert.throws(() => validateClient(bad),/Invalid client observation/);
  }
  for (const text of ['private-name',JSON.stringify({...r,private:2}),' '.repeat(16385)]) {
    writeFileSync(file,text);
    assert.throws(() => readClient(file),{message:'Could not read client observation'});
  }
});
