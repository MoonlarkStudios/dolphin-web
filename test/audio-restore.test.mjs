// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {getEventListeners} from 'node:events';
import {runInNewContext} from 'node:vm';
import {audioRestoreReport, observeAudioRestore} from './audio-restore.mjs';
import {audioCoverage} from './audio-schedule.mjs';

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
      runInNewContext('(' + fn + ')(arg)', {window, arg, document,
        performance:{now:() => clock.currentTime * 1000},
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
  await window.waitForAudioPrefix(30000);
  assert.equal(clock.currentTime, 5.125);
  assert.equal(window.waitForAudioPrefix, undefined);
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
    await assert.rejects(p.window.waitForAudioPrefix(interrupt ? 30000 : 100), /interrupted/);
    assert.equal(getEventListeners(p.presentation.resetEvents, 'change').length, 0);
    assert.equal(p.window.waitForAudioPrefix, undefined);
  }
});
