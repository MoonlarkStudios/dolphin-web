// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {observeRefill, refillSummary} from './refill.mjs';
import {checkRefillTrace, observeRefillTrace, summarizeRefillTrace} from './refill-trace.mjs';

function fakeWorker(policy) {
  const clock = {currentTime:0};
  const source = {id:1, bufQueue:[{id:0}], bufsProcessed:0, audioQueue:[]};
  const ctx = {audioCtx:clock, sources:{1:source}};
  function getSourceParam() { return 17; }
  function scheduleContextAudio() { return 23; }
  const AL = {currentCtx:ctx, getSourceParam, scheduleContextAudio, QUEUE_INTERVAL:25};
  const stats = {lowWater:false, boosts:0, resets:0};
  const presentation = {stats:{epoch:0}, reset() { this.stats.epoch = this.stats.appliedEpoch = 1; }};
  const core = {AL, presentation, UTF8ToString:v => v,
    _DolphinWeb_AudioStats:() => JSON.stringify(stats),
    _DolphinGuestRefill(v) { stats.lowWater = !!v; return 1; }};
  const window = {EJS_emulator:{Module:core}, scheduledAudio:() => [{}]};
  let next;
  const scope = {window, requestAnimationFrame(cb) { next = cb; return 5; },
    cancelAnimationFrame(id) { assert.equal(id, 5); next = null; }};
  runInNewContext('(' + observeRefill + ')(policy)', {...scope, policy});
  runInNewContext('(' + observeRefillTrace + ')()', scope);
  return {
    start:() => presentation.reset(),
    timer(at, queued = false) {
      clock.currentTime = at;
      source.bufQueue[0].id = queued ? 1 : 0;
      assert.equal(AL.scheduleContextAudio(ctx), 23);
    },
    frame(at) { clock.currentTime = at; next(); },
    poll(at, submit = false) {
      clock.currentTime = at;
      assert.equal(AL.getSourceParam('alGetSourcef', 1, 0x1024), 17);
      if (submit) AL.getSourceParam('alGetSourcei', 1, 0x1010);
    },
    end() {
      const result = window.finishRefill();
      assert.equal(AL.getSourceParam, getSourceParam);
      assert.equal(AL.scheduleContextAudio, scheduleContextAudio);
      assert.equal(next, null);
      return result;
    }
  };
}

const gameplay = {seconds:1, uncoveredMs:0};
function replay(policy) {
  const w = fakeWorker(policy);
  w.poll(0, true); // Pre-reset calls at the same clock value must be excluded.
  w.start();
  w.poll(0, true);
  w.timer(.015);
  w.timer(.025);
  w.frame(.03);
  w.poll(.045);
  w.timer(.050);
  w.timer(.070, true);
  w.timer(.095, true);
  w.timer(.190);
  w.poll(.220, true);
  w.frame(1.01);
  w.timer(1.02);
  w.poll(1.03, true);
  return refillSummary({refill:w.end(), intervals:[
    {at:0, end:2, queued:0}, // stale
    {at:0, end:.010, queued:0},
    {at:.035, end:.035, queued:.035}, // cancelled
    {at:.22, end:2, queued:.22}
  ]}, 0, 1, 2);
}

test('extra worker diagnostics separate empty turns, polling, backlog and missed timer periods', () => {
  for (const policy of ['normal','low']) {
    const row = replay(policy);
    assert.equal(row.policy, policy);
    assert.equal(row.startupGapMs, 210);
    assert.deepEqual(row.trace.startup, {
      durationMs:1000, polls:3, submissions:2, frames:1, timers:6, emptyTimers:4,
      sustained:1, first:{offsetMs:10, durationMs:210, frames:1, timers:6, emptyTimers:4,
        polls:1, submissions:0},
      emptyNoPollMs:10, emptyWithPollMs:25, pendingMs:25, lateTimerMs:45, otherMs:105
    });
    assert.equal(row.trace.gameplay.first, null);
    checkRefillTrace(row, gameplay, true);
    assert.throws(() => checkRefillTrace(row, gameplay, false), /trace/);
  }
});

test('gap attribution partitions across the measurement boundary, preserving tails', () => {
  const events = {polls:[.2,1.1], submissions:[.2,1.1], frames:[.2,1.2],
    timers:[{at:1.2, remaining:1, scheduled:1, polls:2, submissions:2}]};
  const intervals = [{at:.2, end:.8}, {at:1.1, end:1.995}];
  const trace = summarizeRefillTrace(events, intervals, 0, 1, 2);
  assert.equal(trace.startup.sustained, 2);
  assert.equal(trace.startup.lateTimerMs, 300);
  assert.equal(trace.startup.otherMs, 100);
  assert.equal(trace.gameplay.first.durationMs, 100);
  assert.equal(trace.gameplay.lateTimerMs, 50);
  assert.equal(trace.gameplay.otherMs, 55);
  checkRefillTrace({trace, startupGapMs:400}, {seconds:1, uncoveredMs:105}, true);
  for (const patch of [{polls:[.2,.1]}, {frames:[]}, {timers:[{...events.timers[0], remaining:0}]},
    {timers:[{...events.timers[0], polls:1}]}])
    assert.throws(() => summarizeRefillTrace({...events,...patch}, intervals, 0, 1, 2), /trace/);
});

test('offline checks reject incomplete, inconsistent and unexpected worker traces', () => {
  checkRefillTrace(undefined, gameplay, false);
  assert.throws(() => checkRefillTrace({}, gameplay, true), /trace/);
  for (const mutate of [s => ++s.otherMs, s => s.pendingMs = -1, s => s.first = null,
    s => s.first.timers++, s => s.first.offsetMs = 999, s => s.emptyTimers = 0]) {
    const row = replay('normal');
    mutate(row.trace.startup);
    assert.throws(() => checkRefillTrace(row, gameplay, true), /trace/);
  }
  for (const bad of [{seconds:2}, {uncoveredMs:1}])
    assert.throws(() => checkRefillTrace(replay('low'), {...gameplay,...bad}, true), /trace/);
});
