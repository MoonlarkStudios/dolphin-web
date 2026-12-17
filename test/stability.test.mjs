import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { observeAudioSchedule, summarizeAudio } from './audio-schedule.mjs';
import { measureCanvas } from './measure-canvas.mjs';
import { summarizePresentation } from './presentation.mjs';
import { measureSegments, segmentCount, summarizeStability } from './stability.mjs';

const driver = {submitted:10, rate:44100, rejected:0, suspended:0, restarts:0, resets:0, added:0, trimmed:0};

test('segment limits apply to the whole stability run and preserve other profiles', () => {
  assert.equal(segmentCount(undefined, 'guest', 12), 1);
  assert.equal(segmentCount('10', 'stability', 60), 10);
  for (const value of ['0', '1.5', '-2', '11', 'nan', '']) {
    assert.throws(() => segmentCount(value, 'stability', 12), /BENCH_SEGMENTS/);
  }
  assert.throws(() => segmentCount('3', 'stability', 204), /BENCH_SEGMENTS/);
  assert.throws(() => segmentCount('2', 'guest', 24), /BENCH_SEGMENTS/);
});

test('segmented playback weights elapsed time, retains slow samples and requires fresh restores', async () => {
  const samples = [
    {seconds:4, speedPercent:100, changedHz:50, longestChangeGapMs:30, gpu:{epoch:1},
      presentation:{new:220}, audio:{uncoveredMs:0, driver:{rejected:0, restarts:1}}},
    {seconds:6, speedPercent:50, changedHz:5, longestChangeGapMs:2000, gpu:{epoch:2},
      presentation:{new:120}, audio:{uncoveredMs:7.5, driver:{rejected:14, restarts:0}}}
  ];
  const measure = () => samples[0];
  assert.equal(await measureSegments(1, measure), samples[0]);
  await assert.rejects(measureSegments(2, measure), /presentation reset/);
  let i = 0;
  assert.deepEqual(await measureSegments(2, async () => samples[i++]), {
    seconds:10, speedPercent:70, changedHz:23, newHz:34, longestChangeGapMs:2000,
    uncoveredMs:7.5, rejected:14, restarts:1, segments:samples
  });
  await assert.rejects(measureSegments(2, async () => { throw Error('Rejected state'); }), /Rejected state/);
});

test('the Web Audio probe tracks offsets, playback rates, cancelled buffers and context changes', () => {
  const context = Object.assign(new EventTarget(), {currentTime:1, state:'running'});
  class Source {
    context = context;
    playbackRate = {value:2};
    buffer = {duration:1, numberOfChannels:2, getChannelData:channel => [channel ? 0.5 : 0]};
    start() {}
    stop() {}
  }
  function getSourceParam(api, id) {
    assert.equal(this, core.AL);
    return id;
  }
  const core = {AL:{currentCtx:{audioCtx:context}, getSourceParam}, _DolphinWeb_AudioStats:() => JSON.stringify(driver),
    UTF8ToString:value => value};
  const window = {EJS_emulator:{Module:core}};
  runInNewContext('(' + observeAudioSchedule + ')()', {window, AudioBufferSourceNode:Source});
  const end = window.beginAudioAudit();
  assert.equal(core.AL.getSourceParam('alGetSourcei', 2, 0x1010), 2);
  core.AL.getSourceParam('alGetSourcei', 2, 0x1016);
  core.AL.getSourceParam('alGetSourcef', 2, 0x1010);
  new Source().start(1, 0.5);
  const cancel = new Source();
  cancel.start(1.25);
  cancel.stop(1.5);
  const future = new Source();
  future.start(1.75);
  future.stop();
  context.currentTime = 2;
  const {intervals, stateQueries} = end();
  assert.equal(stateQueries, 1);
  assert.equal(core.AL.getSourceParam, getSourceParam);
  assert.throws(window.beginAudioAudit(), /No OpenAL source state queries/);
  assert.deepEqual(Array.from(intervals, i => i.end), [1.25, 1.5]);
  assert.ok(intervals.every(i => i.signal));
  const finish = window.beginAudioAudit();
  context.dispatchEvent(new Event('statechange'));
  assert.throws(finish, /context changed/);
  assert.equal(core.AL.getSourceParam, getSourceParam);
});
const audio = {from:1, to:2, before:driver, after:{...driver, submitted:110, rejected:2}, intervals:[
  {at:1.5, end:1.9, queued:1.47, signal:true},
  {at:1.1, end:1.35, queued:1.07, signal:true},
  {at:1.25, end:1.4, queued:1.23, signal:false},
  {at:1.3, end:1.29, queued:1.2, signal:false}
]};

test('OpenAL schedule counts both window edges, merges overlap and ignores cancellations', () => {
  const result = summarizeAudio(audio);
  assert.equal(result.uncoveredMs, 300);
  assert.equal(result.uncoveredPercent, 30);
  assert.equal(result.worstGapMs, 100);
  assert.equal(result.gapsOver1Ms, 3);
  assert.equal(result.buffers, 3);
  assert.equal(result.nonSilent, 2);
  assert.equal(result.driver.submitted, 100);
  assert.equal(result.driver.rejected, 2);
  const pressure = {...audio, before:{...audio.before, limited:1, refills:4},
    after:{...audio.after, limited:6, refills:6}};
  assert.equal(summarizeAudio(pressure).driver.limited, 5);
  assert.equal(summarizeAudio(pressure).driver.refills, 2);
  assert.throws(() => summarizeAudio({...pressure, after:audio.after}), /Invalid OpenAL counter/);
  assert.equal(result.leadP50Ms, 30);
  const spanning = [{at:0.9, end:2.1, queued:0.7, signal:true}];
  assert.equal(summarizeAudio({...audio, intervals:spanning}).uncoveredMs, 0);
  assert.throws(() => summarizeAudio({...audio, intervals:[]}), /non-silent/);
  assert.throws(() => summarizeAudio({...audio, after:{...audio.after, resets:1}}), /Interrupted/);
});

test('sustained windows keep stalls, split crossings and assign boundary swaps only once', () => {
  const sound = {...audio, from:10, to:130, intervals:[
    {at:9, end:50, queued:8.98, signal:true}, {at:109, end:131, queued:109, signal:false}
  ]};
  // Different clock origin and elapsed time from audio, like a real trace.
  const video = {from:1000, to:121040, frames:[1000, 31010, 121040].map(at => ({at, kind:'new'})),
    changeTimes:[31010, 31011, 31012, 121040]};
  const {audio:total, presentation, windows} = summarizeStability(sound, video, 120);
  assert.deepEqual(windows.map(w => w.uncoveredMs), [0, 20000, 30000, 9000]);
  assert.equal(windows.reduce((n, w) => n + w.uncoveredMs, 0), total.uncoveredMs);
  assert.deepEqual(windows.map(w => w.new), [1, 1, 0, 1]);
  assert.deepEqual(windows.map(w => w.changedHz), [0, 0.1, 0, 0.03]);
  assert.equal(windows.reduce((n, w) => n + w.new, 0), presentation.new);
  assert.equal(windows[2].longestMs, 30010);
  assert.equal(windows[2].leadP50Ms, null);
  assert.equal(windows[3].nonSilent, 0);
  assert.equal(windows[1].leadP50Ms, 20);
  assert.equal(summarizeStability(audio, video, 12).windows, undefined);
  assert.throws(() => summarizeStability(sound, {...video, frames:[]}, 120), /Missing/);
});

test('the timing probe waits for delayed swaps without extending audio, guest or video time', async () => {
  let now = 0, index = 0, observe;
  const runtime = {
    observe(fn) {
      this.onDolphinPresent = fn;
      return () => { delete this.onDolphinPresent; };
    },
    async flush() {
      assert.equal(observe, undefined);
      await Promise.resolve();
      now += 100;
      this.onDolphinPresent('new', 4980);
      this.onDolphinPresent('new', 5020);
    }
  };
  const video = {
    play() {},
    requestVideoFrameCallback(fn) { observe = fn; return 1; },
    cancelVideoFrameCallback() { observe = undefined; }
  };
  const scene = {
    canvas:{captureStream:() => ({getTracks:() => []})},
    ticks:() => now, stick() {}, audioRunning:() => true
  };
  const result = await runInNewContext('(' + measureCanvas + ')({seconds:4,clockHz:1000})', {
    window:{scene, EJS_emulator:{Module:{presentation:runtime}}, beginAudioAudit:() => () => ({end:now})},
    performance:{timeOrigin:1000, now:() => now}, document:{createElement:() => video},
    OffscreenCanvas:class {
      getContext() {
        return {drawImage() {}, getImageData:() => ({data:new Uint8Array(32).fill(index * 10)})};
      }
    },
    setTimeout(fn, ms) {
      now += ms;
      if (now <= 2250) observe(now, {presentedFrames:++index});
      fn();
    }
  });
  assert.equal(result.seconds, 4);
  assert.equal(result.speedPercent, 100);
  assert.equal(result.audio.end, 4000);
  assert.equal(result.longestChangeGapMs, 1750);
  assert.deepEqual(Array.from(result.presentation.changeTimes), [1950, 3250]);
  assert.equal(summarizePresentation(result.presentation).new, 1);
  assert.equal(runtime.onDolphinPresent, undefined);
});

test('worker submissions distinguish new pictures, repeated swaps and a frozen tail', () => {
  const frames = [{at:900, kind:'new'}, {at:1060, kind:'new'}, {at:1090, kind:'new'},
    {at:1200, kind:'repeat'}, {at:1400, kind:'unknown'}, {at:2001, kind:'new'}];
  const result = summarizePresentation({from:1000, to:2000, frames});
  assert.equal(result.longestMs, 910);
  assert.equal(result.newHz, 2);
  assert.equal(result.repeat, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.over50Ms, 2);
  frames[3].kind = 'older';
  assert.throws(() => summarizePresentation({from:1000, to:2000, frames}), /out-of-order/);
});
