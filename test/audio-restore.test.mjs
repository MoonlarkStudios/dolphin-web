// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getEventListeners} from 'node:events';
import {runInNewContext} from 'node:vm';
import {audioRestoreReport, observeAudioRestore} from './audio-restore.mjs';
import {audioCoverage} from './audio-schedule.mjs';

const origin = 1700000000000;

function player() {
  const clock = Object.assign(new EventTarget(), {currentTime:0, state:'running'});
  const document = new EventTarget();
  const source = {id:1, bufQueue:[{id:0}], bufsProcessed:0, audioQueue:[]};
  const context = {audioCtx:clock, sources:{1:source}};
  const AL = {currentCtx:context, QUEUE_INTERVAL:25, getSourceParam() {}, scheduleContextAudio() {}};
  const stats = {epoch:0, appliedEpoch:0, active:true};
  const presentation = {stats, resetEvents:new EventTarget(), reset() { ++this.stats.epoch; }};
  const core = {AL, presentation, _DolphinWeb_Loop(command, wait) { wait(); },
    _DolphinWeb_Profile() { throw Error('Unexpected profiling'); },
    _GetLastLoadedCheckpointGeneration(wait) { core._DolphinWeb_Loop(0, wait); }};
  const schedule = [];
  const window = {EJS_emulator:{Module:core}, scheduledAudio:() => schedule};
  let frame;
  const page = {
    async evaluate(fn, arg) {
      runInNewContext('(' + fn + ')(arg)', {window, arg, document, SharedArrayBuffer,
        performance:{timeOrigin:origin, now:() => clock.currentTime * 1000},
        setTimeout(cb, ms) { clock.currentTime += ms / 1000; cb(); },
        requestAnimationFrame(cb) { frame = cb; return 7; },
        cancelAnimationFrame(id) { assert.equal(id, 7); frame = undefined; }});
    }
  };
  const packet = (at, end, signal = true) => schedule.push({queued:at, at, end, signal});
  const timer = at => {
    clock.currentTime = at;
    AL.scheduleContextAudio(context);
    frame();
  };
  const original = {...core}, originalDriver = {...AL}, reset = presentation.reset;
  const run = () => {
    const start = clock.currentTime;
    const from = start + 1, to = from + 30;
    packet(start, from); // An older packet queued on the same clock quantum.
    presentation.reset();
    timer(start + .01);
    timer(start + .035);
    packet(start + .05, start + .05); // cancelled
    packet(start + .1, start + .3, false);
    clock.currentTime = start + .3;
    core._GetLastLoadedCheckpointGeneration(() => { clock.currentTime = start + .4; });
    stats.appliedEpoch = stats.epoch;
    packet(start + .4, from + 2);
    clock.currentTime = from;
    window.audioRestoreBaseline(from);
    schedule.splice(0, schedule.length - 1);
    schedule[0].end = from + .75; // the crossing node was stopped after baseline
    timer(from + .8);
    timer(from + .825);
    AL.getSourceParam('alGetSourcef', 1, 0x1024);
    AL.getSourceParam('alGetSourcei', 1, 0x1010);
    packet(from + 1.25, from + 4.95);
    packet(from + 5.05, to);
    clock.currentTime = to;
    const raw = window.finishAudioRestore(to);
    assert.equal(frame, undefined);
    assert.equal(window.finishAudioRestore, undefined);
    assert.equal(window.finishRefill, undefined);
    assert.equal(window.audioRestoreBaseline, undefined);
    assert.equal(presentation.reset, reset);
    assert.deepEqual(core, original);
    assert.deepEqual(AL, originalDriver);
    return {raw:structuredClone(raw), audio:audioCoverage({from, to, intervals:schedule})};
  };
  return {page, window, clock, stats, presentation, packet, run, timer, schedule, document, core};
}

test('release traces isolate each restore, split crossing gaps and leave the normal coverage unchanged', async () => {
  const {page, run} = player();
  for (let i = 0; i < 2; ++i) {
    await observeAudioRestore(page);
    const {raw, audio} = run();
    const report = audioRestoreReport(raw, audio);
    assert.equal(report.firstMs, 100);
    assert.equal(report.firstSignalMs, 400);
    assert.equal(report.startupGapMs, 200);
    assert.equal(report.startup.fences.generationMs, 100);
    assert.equal(report.startup.emptyNoPollMs, 25);
    assert.equal(report.gameplay.emptyNoPollMs, 25);
    assert.equal(report.gameplay.first.offsetMs, 750);
    assert.equal(report.firstSecondGapMs, 250);
    assert.equal(report.nextFourSecondsGapMs, 300);
    assert.equal(report.remainingGapMs, 50);
    assert.equal(audio.uncoveredMs, 600);
    assert.ok(!('intervals' in report || 'events' in report));
  }
});

test('release diagnostics reject missing evidence, intervening resets and stale scheduled tails', async () => {
  const {page, window, clock, presentation, packet, stats} = player();
  await observeAudioRestore(page);
  await assert.rejects(observeAudioRestore(page), /arm/);
  assert.throws(() => window.audioRestoreBaseline(.1), /acknowledged/);
  packet(0, .6);
  presentation.reset();
  assert.throws(() => presentation.reset(), /Repeated/);
  clock.currentTime = .5;
  assert.throws(() => window.audioRestoreBaseline(.5), /acknowledged/);
  stats.appliedEpoch = 1;
  assert.throws(() => window.audioRestoreBaseline(.5), /overlaps/);
  assert.throws(() => audioRestoreReport(), /Missing/);
});

test('release diagnostics reject evidence mismatched to the window and invalid schedule origins', async () => {
  const {page, run} = player();
  await observeAudioRestore(page);
  const {raw, audio} = run();
  assert.throws(() => audioRestoreReport(raw, {...audio, uncoveredMs:0}), /disagree/);
  assert.throws(() => audioRestoreReport({...raw, from:raw.to}, audio), /Missing/);
  raw.intervals[0].queued = raw.start - 1;
  assert.throws(() => audioRestoreReport(raw, audio), /Missing/);
});

test('passive timing uses the acknowledgement event and excludes the subsequent native checks', async () => {
  const {page, clock, window, stats, presentation, timer, packet, schedule, document, core} = player();
  await observeAudioRestore(page, 'passive');
  presentation.reset();
  presentation.resetEvents.dispatchEvent(new Event('change')); // accepted only
  clock.currentTime = .125;
  stats.appliedEpoch = 1;
  presentation.resetEvents.dispatchEvent(new Event('change'));
  packet(.125, .625);
  timer(.70);
  timer(.725);
  packet(1.125, 5.125);
  await window.restoreWithAudioPrefix(() => 30000);
  assert.equal(clock.currentTime, 5.125);
  assert.equal(window.restoreWithAudioPrefix, undefined);
  assert.equal(getEventListeners(presentation.resetEvents, 'change').length, 0);
  assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  assert.equal(getEventListeners(clock, 'statechange').length, 0);

  // A generation read stalls the browser after the passive recording.
  core._GetLastLoadedCheckpointGeneration(() => { clock.currentTime = 5.5; });
  window.audioRestoreBaseline(5.5);
  schedule.length = 0;
  timer(5.6);
  core.AL.getSourceParam('alGetSourcef', 1, 0x1024);
  core.AL.getSourceParam('alGetSourcei', 1, 0x1010);
  packet(5.5, 35.5);
  clock.currentTime = 35.5;
  const raw = structuredClone(window.finishAudioRestore(35.5));
  const audio = audioCoverage({from:5.5, to:35.5, intervals:schedule});
  const report = audioRestoreReport(raw, audio, 'passive');
  assert.equal(report.startupGapMs, 1000);
  assert.equal(report.startup.fences.generationMs, 375);
  assert.equal(report.passive.ackMs, 125);
  assert.equal(report.passive.durationMs, 5000);
  assert.equal(report.passive.uncoveredMs, 500);
  assert.equal(report.passive.emptyNoPollMs, 25);
  assert.equal(report.passive.fences.count, 0);
  assert.throws(() => audioRestoreReport(raw, audio), /passive/);
  for (const prefix of [undefined, {ack:.125, end:5.124}, {ack:.125, end:5.126}])
    assert.throws(() => audioRestoreReport({...raw, prefix}, audio, 'passive'), /passive/);
});

test('passive timing requires an event, a stable page and an uninterrupted audio clock', async () => {
  for (const interrupt of [
    undefined, // epoch numbers alone must not start the sample
    ({stats}) => stats.active = false,
    ({clock}) => clock.dispatchEvent(new Event('statechange')),
    ({document}) => document.dispatchEvent(new Event('visibilitychange'))
  ]) {
    const p = player();
    await observeAudioRestore(p.page, 'passive');
    p.presentation.reset();
    p.stats.appliedEpoch = 1;
    if (interrupt) {
      p.presentation.resetEvents.dispatchEvent(new Event('change'));
      interrupt(p);
    }
    await assert.rejects(p.window.restoreWithAudioPrefix(() => interrupt ? 30000 : 100), /interrupted/);
    assert.equal(getEventListeners(p.presentation.resetEvents, 'change').length, 0);
    assert.equal(p.window.restoreWithAudioPrefix, undefined);
  }
});

function producerPlayer(bytes = 128) {
  const p = player();
  const calls = [];
  const buffer = new SharedArrayBuffer(bytes);
  const words = new Uint32Array(buffer, 64, 16);
  words[0] = 2;
  Object.assign(p.core, {
    HEAPU8:new Uint8Array(buffer),
    _DolphinWeb_HarnessLoadStatsEnable(on) { calls.push(on); },
    _DolphinWeb_HarnessLoadStats:() => 64,
    _DolphinWeb_HarnessLoadStatsWords:() => 16
  });
  return {...p, words, calls};
}

test('producer captures only the passive interval and unwraps independent v2 counters', async () => {
  const {page, window, clock, stats, presentation, packet, calls, words, schedule, timer, core} = producerPlayer();
  await observeAudioRestore(page, 'producer');
  const deadline = await window.restoreWithAudioPrefix(() => {
    assert.deepEqual(calls, [1]);
    presentation.reset();
    words.fill(0xfffffffe, 1);
    clock.currentTime = .125;
    stats.appliedEpoch = 1;
    presentation.resetEvents.dispatchEvent(new Event('change'));
    for (let i = 1; i < words.length; ++i) words[i] += i;
    packet(.125, 5.125);
    timer(.25);
    presentation.resetEvents.dispatchEvent(new Event('change'));
    return 30000;
  });
  assert.equal(deadline, 30000);
  assert.equal(clock.currentTime, 5.125);
  assert.deepEqual(calls, [1, 0]);
  words.fill(1000, 1);
  window.audioRestoreBaseline(5.125);
  schedule.length = 0;
  timer(5.2);
  core.AL.getSourceParam('alGetSourcef', 1, 0x1024);
  core.AL.getSourceParam('alGetSourcei', 1, 0x1010);
  packet(5.125, 35.125);
  clock.currentTime = 35.125;
  const raw = structuredClone(window.finishAudioRestore(35.125));
  const audio = audioCoverage({from:5.125, to:35.125, intervals:schedule});
  const {passive} = audioRestoreReport(raw, audio, 'producer');
  assert.equal(passive.durationMs, 5000);
  assert.equal(passive.fences.count, 0);
  assert.deepEqual(passive.producer, {
    texLoads:1, texBytes:2, texDecodeUs:3, texCopyPushUs:4, shaderCompiles:5,
    shaderGenUs:6, shaderXlatPushUs:7, pipelineMisses:8, pipelineUs:9,
    xlatGlslangUs:10, xlatNagaUs:11, xlatPushUs:12, xlatWgslBytes:13, xlatDuplicates:14, xlatUntracked:15
  });
  assert.throws(() => audioRestoreReport(raw, audio, 'passive'), /producer/);
  for (const producer of [undefined, [], Array(15).fill(-1)]) {
    raw.prefix.producer = producer;
    assert.throws(() => audioRestoreReport(raw, audio, 'producer'), /producer/);
  }
});

test('producer stops counters on ABI mismatch, failed restore or interrupted prefix', async () => {
  for (const failure of ['version', 'size', 'load', 'clock']) {
    const {page, window, core, words, calls, clock} = producerPlayer();
    if (failure === 'version') words[0] = 1;
    if (failure === 'size') core._DolphinWeb_HarnessLoadStatsWords = () => 15;
    await observeAudioRestore(page, 'producer');
    await assert.rejects(window.restoreWithAudioPrefix(() => {
      if (failure === 'load') throw Error('Load failed');
      assert.equal(failure, 'clock');
      clock.dispatchEvent(new Event('statechange'));
      return 30000;
    }), /producer|Load failed|interrupted/);
    assert.deepEqual(calls, [1, 0]);
    assert.equal(window.restoreWithAudioPrefix, undefined);
  }
});

function fieldPlayer() {
  const p = producerPlayer(128 + 8192 * 32);
  const {core, clock, words, presentation, stats, timer} = p;
  const ring = new Uint32Array(words.buffer, 128);
  const viCalls = [];
  let head = 0xfffffffd, generation = 0xffffffff;
  const outside = () => assert.ok(clock.currentTime === 0 || clock.currentTime >= 5.125);
  Object.assign(core, {
    _DolphinWeb_HarnessCaptureState:() => 0, _DolphinWeb_HarnessEnabled:() => 0,
    _DolphinWeb_HarnessViRing:() => 128, _DolphinWeb_HarnessViRingCapacity:() => 8192,
    _DolphinWeb_HarnessViRingHead() { outside(); return head | 0; },
    _DolphinWeb_HarnessLoadGeneration() { outside(); return generation | 0; },
    _DolphinWeb_HarnessEnable(on) { viCalls.push(on); }
  });
  function output(vi, ms) {
    const slot = head % 8192 * 8;
    new DataView(words.buffer, 128).setFloat64(slot * 4 + 8, origin + ms, true);
    ring[slot + 6] = vi;
    ring[slot] = 2 * ++head;
    head >>>= 0;
    return slot;
  }
  function restore(failure) {
    output(117, 80); // prior timeline drained during load
    if (failure !== 'generation') generation = 0;
    clock.currentTime = .1;
    words[9] = 0xfffffffe;
    presentation.reset();
    const first = output(1, 110);
    if (failure === 'odd') ++ring[first];
    if (failure === 'stale') ring[first] -= 2;
    if (failure === 'clock') clock.dispatchEvent(new Event('statechange'));
    words[9] += 3;
    clock.currentTime = .125;
    stats.appliedEpoch = 1;
    presentation.resetEvents.dispatchEvent(new Event('change'));
    timer(.14);
    words[9] += 4;
    clock.currentTime = .15;
    core.AL.getSourceParam('alGetSourcef', 1, 0x1024);
    output(2, 160);
    output(3, 162);
    words[9] += 5;
    timer(.175);
    timer(.2);
    timer(.225);
    timer(.25); // same timestamp as the next output
    if (failure !== 'short') output(failure === 'ordinal' ? 5 : 4, failure === 'late' ? 6000 : 250);
    timer(.275);
    if (failure === 'overflow') head += 8192;
    if (failure === 'samples') for (let i = 0; i < 4096; ++i) timer(.3);
    p.packet(.125, .175);
    p.packet(.275, 5.125);
    return 30000;
  }
  return {...p, restore, viCalls};
}

test('fields align scanouts around acknowledgement, shared brackets and wrapping counters', async () => {
  const {page, window, core, clock, calls, viCalls, restore, schedule, timer, packet} = fieldPlayer();
  await observeAudioRestore(page, 'fields');
  await window.restoreWithAudioPrefix(restore);
  assert.deepEqual(viCalls, [1, 0]);
  assert.deepEqual(calls, [1, 0]);
  assert.equal(window.restoreFields, undefined);
  window.audioRestoreBaseline(5.125);
  schedule.length = 0;
  timer(5.2);
  core.AL.getSourceParam('alGetSourcef', 1, 0x1024);
  core.AL.getSourceParam('alGetSourcei', 1, 0x1010);
  packet(5.125, 35.125);
  clock.currentTime = 35.125;
  const raw = structuredClone(window.finishAudioRestore(35.125));
  const audio = audioCoverage({from:5.125, to:35.125, intervals:schedule});
  const {passive} = audioRestoreReport(raw, audio, 'fields');
  assert.equal(passive.uncoveredMs, 100);
  assert.equal(passive.producer.pipelineUs, 9);
  assert.deepEqual(passive.fields.map(({vi, atMs, intervalMs, before, after}) =>
    [vi, atMs, intervalMs, before.atMs, after.audioMs, before.pipelineUs, after.pipelineUs]), [
    [1, -15, 10, -25, 0, 0, 3],
    [2, 35, 50, 25, 50, 7, 12],
    [3, 37, 2, 25, 50, 7, 12],
    [4, 125, 88, 100, 150, 12, 12]
  ]);
  assert.throws(() => audioRestoreReport(raw, audio, 'producer'), /field mode/);
  const corrupt = structuredClone(raw);
  corrupt.prefix.fields.points[1].at = Infinity;
  assert.throws(() => audioRestoreReport(corrupt, audio, 'fields'), /VI timing/);
  raw.prefix.fields.points[1].before.values[0] = -1;
  assert.throws(() => audioRestoreReport(raw, audio, 'fields'), /VI work/);
});

test('fields reject incomplete evidence and release only owned instrumentation', async () => {
  for (const failure of ['busy', 'layout', 'clock', 'odd', 'stale', 'short', 'overflow',
    'generation', 'ordinal', 'samples', 'late']) {
    const {page, window, core, calls, viCalls, restore} = fieldPlayer();
    if (failure === 'busy') core._DolphinWeb_HarnessCaptureState = () => 1;
    if (failure === 'layout') core._DolphinWeb_HarnessViRingCapacity = () => 100;
    await observeAudioRestore(page, 'fields');
    await assert.rejects(window.restoreWithAudioPrefix(() => restore(failure)), /VI|interrupted/, failure);
    assert.deepEqual(calls, [1, 0]);
    assert.deepEqual(viCalls, ['busy', 'layout'].includes(failure) ? [] : [1, 0]);
    assert.equal(window.restoreFields, undefined);
  }
});
