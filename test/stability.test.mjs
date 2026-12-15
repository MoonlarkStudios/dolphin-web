import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { observeAudioSchedule, summarizeAudio } from './audio-schedule.mjs';
import { measureCanvas } from './measure-canvas.mjs';
import { summarizePresentation } from './presentation.mjs';

const driver = {submitted:10, rate:44100, rejected:0, suspended:0, restarts:0, resets:0, added:0, trimmed:0};

test('the Web Audio probe tracks offsets, playback rates, cancelled buffers and context changes', () => {
  const context = Object.assign(new EventTarget(), {currentTime:1, state:'running'});
  class Source {
    context = context;
    playbackRate = {value:2};
    buffer = {duration:1, getChannelData:() => [0.5]};
    start() {}
    stop() {}
  }
  const core = {AL:{currentCtx:{audioCtx:context}}, _DolphinWeb_AudioStats:() => JSON.stringify(driver),
    UTF8ToString:value => value};
  const window = {EJS_emulator:{Module:core}};
  runInNewContext('(' + observeAudioSchedule + ')()', {window, AudioBufferSourceNode:Source});
  const end = window.beginAudioAudit();
  new Source().start(1, 0.5);
  const cancel = new Source();
  cancel.start(1.25);
  cancel.stop(1.5);
  const future = new Source();
  future.start(1.75);
  future.stop();
  context.currentTime = 2;
  const {intervals} = end();
  assert.deepEqual(Array.from(intervals, i => i.end), [1.25, 1.5]);
  const finish = window.beginAudioAudit();
  context.dispatchEvent(new Event('statechange'));
  assert.throws(finish, /context changed/);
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
  assert.equal(result.leadP50Ms, 30);
  const spanning = [{at:0.9, end:2.1, queued:0.7, signal:true}];
  assert.equal(summarizeAudio({...audio, intervals:spanning}).uncoveredMs, 0);
  assert.throws(() => summarizeAudio({...audio, intervals:[]}), /non-silent/);
  assert.throws(() => summarizeAudio({...audio, after:{...audio.after, resets:1}}), /Interrupted/);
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
