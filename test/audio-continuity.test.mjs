// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {checkContinuity, continuitySummary, installAudioWindow, observeContinuityController,
  observeContinuityWorklet, recordQuantum, traceAudio} from './audio-continuity.mjs';

const clocks = Array.from({length:21}, (_, i) => [i * 100, 10 + i / 10]);
const bounds = {from:800, to:1800};
const interval = (at, end, signal = true) => ({at, end, queued:at, signal});
const intervals = [interval(9, 10.75), interval(10.81, 11.5), interval(11.45, 11.75), interval(11.79, 12)];

test('the OpenAL schedule clips a startup hole at field zero and discards the tail after field 1440', () => {
  const report = continuitySummary({clocks, intervals}, bounds, false);
  assert.equal(report.source, 'openal');
  assert.deepEqual(report.warmup, {seconds:.8, buffers:1, nonSilent:1, uncoveredMs:50, gapsOver1Ms:1, worstGapMs:50});
  assert.deepEqual(report.gameplay, {seconds:1, buffers:3, nonSilent:3, uncoveredMs:50, gapsOver1Ms:2, worstGapMs:40});
  assert.throws(() => continuitySummary({clocks, intervals:[interval(9, 10.8)]}, bounds, false), /continuity/);
});

function pcm() {
  const trace = new Int32Array(new SharedArrayBuffer(5000 * 4));
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  const first = 10 * 375;
  for (let i = 0; i < 750; ++i) {
    const inactive = i < 10;
    const underrunFrames = i === 299 || i === 301 ? 128 : i === 300 || i === 308 ? 64 : 0;
    const consumedFrames = inactive ? 0 : 128 - underrunFrames;
    right[0] = i % 2 && consumedFrames ? 0.25 : 0;
    recordQuantum(trace, (first + i) * 128, left, right, {consumedFrames, underrunFrames});
  }
  return {first, clocks, quanta:Array.from(trace.slice(first))};
}

test('worklet coverage includes prefill and unions adjacent partial and complete underruns', () => {
  const {warmup, gameplay, source} = continuitySummary(pcm(), bounds, true);
  assert.equal(source, 'worklet');
  assert.equal(warmup.uncoveredMs, 29.33);
  assert.equal(warmup.gapsOver1Ms, 2);
  assert.equal(warmup.worstGapMs, 26.67);
  assert.deepEqual(gameplay, {seconds:1, buffers:374, nonSilent:186, uncoveredMs:5.33, gapsOver1Ms:2, worstGapMs:4});
});

test('missing, inactive and corrupt worklet coverage cannot look like uninterrupted gameplay', () => {
  const sample = pcm();
  for (const word of [0, -1, 257, 513, 750, NaN, undefined])
    assert.throws(() => continuitySummary({...sample, quanta:sample.quanta.with(300, word)}, bounds, true), /worklet/);
  const left = new Float32Array(128);
  for (const counts of [{consumedFrames:128, underrunFrames:1}, {consumedFrames:12, underrunFrames:0}]) {
    const trace = new Int32Array(new SharedArrayBuffer(8));
    recordQuantum(trace, 128, left, left, counts);
    assert.equal(trace[0], -1);
  }
});

test('the trace consumes only its own anchors and rejects ambiguous or unstable clock mappings', async () => {
  const marks = [
    {name:'dolphin.audio.start', ts:1e6}, {name:'dolphin.field.0', ts:1.8e6},
    {name:'dolphin.break.1440', ts:2.8e6}, {name:'dolphin.audio.finish', ts:3e6}
  ];
  const page = {evaluate:async () => ({clocks, start:0, finish:2000, intervals})};
  const trace = await traceAudio(page, async () => marks, false);
  assert.deepEqual(await trace.finish(), marks.slice(1, 3));
  assert.deepEqual(trace.summary(), continuitySummary({clocks, intervals}, bounds, false));
  const duplicate = await traceAudio(page, async () => marks.concat(marks[0]), false);
  await assert.rejects(duplicate.finish(), /clock/);
  for (const samples of [[], clocks.slice(8), clocks.slice(0, 18), clocks.with(2, [200, 9]),
    clocks.with(8, [800, 10.7]), clocks.with(18, [1800, 11.76])])
    assert.throws(() => continuitySummary({clocks:samples, intervals}, bounds, false), /clock|misaligned/);
  const tail = [...clocks.slice(0,19), [1802, 11.8]];
  assert.equal(continuitySummary({clocks:tail, intervals}, {from:800, to:1801}, false).gameplay.seconds, 1);
});

test('context interruptions fail even after the output resumes', () => {
  const context = Object.assign(new EventTarget(), {state:'running', currentTime:1});
  const window = {EJS_emulator:{Module:{AL:{currentCtx:{audioCtx:context}}}}, scheduledAudio:() => []};
  let timer;
  runInNewContext('(' + installAudioWindow + ')(false)', {window, performance,
    setInterval:fn => timer = fn, clearInterval:() => timer = null});
  window.beginAudioWindow();
  timer();
  context.dispatchEvent(new Event('statechange'));
  assert.throws(window.finishAudioWindow, /context changed/);
  assert.equal(timer, null);
  for (const instrument of [observeContinuityController, observeContinuityWorklet])
    assert.throws(() => instrument(''), /Unexpected audio continuity source/);
});

test('offline checks require aligned, non-silent gameplay and consistent gap counters', () => {
  const sample = continuitySummary({clocks, intervals}, bounds, false);
  checkContinuity(sample, false, 1000);
  const worklet = continuitySummary(pcm(), bounds, true);
  for (const buffers of [1, 390]) {
    const gameplay = {...worklet.gameplay, buffers, nonSilent:1};
    assert.throws(() => checkContinuity({...worklet, gameplay}, true, 1000), /continuity/);
  }
  const warmup = {...sample.warmup, buffers:0, nonSilent:0};
  assert.throws(() => checkContinuity({...sample, warmup}, false, 1000), /continuity/);
  assert.throws(() => checkContinuity({...sample, warmup:{...warmup, uncoveredMs:0, worstGapMs:0,
    gapsOver1Ms:0}}, false, 1000), /continuity/);
  checkContinuity({...sample, warmup:{...warmup, uncoveredMs:800, worstGapMs:800}}, false, 1000);
  for (const change of [s => delete s.warmup, s => s.source = 'worklet', s => s.driftMs = 20,
    s => s.gameplay.nonSilent = 0, s => s.gameplay.nonSilent = 4, s => s.gameplay.seconds = .9,
    s => s.gameplay.gapsOver1Ms = 0, s => s.gameplay.worstGapMs = 51, s => s.warmup.uncoveredMs = -1]) {
    const broken = structuredClone(sample);
    change(broken);
    assert.throws(() => checkContinuity(broken, false, 1000), /continuity/);
  }
});

test('the page copies only the active worklet window and rejects a corrupt render trace', () => {
  const {first, quanta} = pcm();
  const audioTrace = {context:Object.assign(new EventTarget(), {state:'running', sampleRate:48000, currentTime:10}),
    quanta:new Int32Array(new SharedArrayBuffer(5000 * 4)),
    quantumFailure:new Int32Array(new SharedArrayBuffer(8 * 4))};
  audioTrace.quanta.set(quanta, first);
  const left = new Float32Array(128);
  const counts = {consumedFrames:128, underrunFrames:0};
  const before = (first - 1) * 128;
  for (let i = 0; i < 2; ++i)
    recordQuantum(audioTrace.quanta, before, left, left, counts, audioTrace.quantumFailure);
  assert.equal(audioTrace.quanta[first - 1], -2);
  const window = {};
  const document = {querySelector:() => ({contentWindow:{audioTrace}})};
  let timer, ms = 0;
  const performance = {mark:() => ({startTime:ms}), now:() => ms};
  runInNewContext('(' + installAudioWindow + ')(true)', {window, document, performance,
    setInterval:fn => timer = fn, clearInterval:() => timer = null});
  window.beginAudioWindow();
  for (const [at, time] of clocks.slice(1)) {
    ms = at;
    audioTrace.context.currentTime = time;
    timer();
  }
  const sample = window.finishAudioWindow();
  assert.equal(sample.first, first);
  assert.equal(sample.bootDuplicates, 1);
  assert.equal(sample.lastBootDuplicate, before);
  assert.equal(sample.quanta.length, 750);
  assert.equal(continuitySummary(sample, bounds, true).gameplay.uncoveredMs, 5.33);
  const edge = {...sample, quanta:sample.quanta.with(0, audioTrace.quanta[first - 1])};
  assert.throws(() => continuitySummary(edge, bounds, true), /worklet/);
  window.beginAudioWindow();
  recordQuantum(audioTrace.quanta, first * 128, left, left, counts, audioTrace.quantumFailure);
  recordQuantum(audioTrace.quanta, 3, left, left, counts, audioTrace.quantumFailure);
  assert.deepEqual([...audioTrace.quantumFailure], [first * 128, 128, 1, 128, 0, 1, 1, before]);
  assert.throws(window.finishAudioWindow, /Invalid worklet timing.*duplicate 1/);
});

test('malformed boot PCM remains fatal even if a timestamp repeats later', () => {
  const trace = new Int32Array(new SharedArrayBuffer(40));
  const failure = new Int32Array(new SharedArrayBuffer(32));
  const left = new Float32Array(128);
  recordQuantum(trace, 128, left, left, {consumedFrames:100, underrunFrames:1}, failure);
  recordQuantum(trace, 0, left, left, {consumedFrames:128, underrunFrames:0}, failure);
  assert.equal(trace[0], -1);
  assert.equal(failure[0], 128);
});
