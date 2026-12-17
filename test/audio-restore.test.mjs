// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {audioRestoreReport, observeAudioRestore} from './audio-restore.mjs';
import {audioCoverage} from './audio-schedule.mjs';

function player() {
  const clock = {currentTime:0, state:'running'};
  const source = {id:1, bufQueue:[{id:0}], bufsProcessed:0, audioQueue:[]};
  const context = {audioCtx:clock, sources:{1:source}};
  const AL = {currentCtx:context, QUEUE_INTERVAL:25, getSourceParam() {}, scheduleContextAudio() {}};
  const stats = {epoch:0, appliedEpoch:0};
  const presentation = {stats, reset() { ++this.stats.epoch; }};
  const core = {AL, presentation, _DolphinWeb_Loop(command, wait) { wait(); },
    _DolphinWeb_Profile() { throw Error('Unexpected profiling'); },
    _GetLastLoadedCheckpointGeneration(wait) { core._DolphinWeb_Loop(0, wait); }};
  const schedule = [];
  const window = {EJS_emulator:{Module:core}, scheduledAudio:() => schedule};
  let frame;
  const page = {
    async evaluate(fn, arg) {
      runInNewContext('(' + fn + ')(arg)', {window, arg, requestAnimationFrame(cb) { frame = cb; return 7; },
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
  return {page, window, clock, stats, presentation, packet, run};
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
