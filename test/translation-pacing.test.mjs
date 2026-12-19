// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {createTranslationPacer, scheduledLeadMs} from '../emulatorjs/translation-pacing.js';

function context(...audioQueue) {
  return {audioCtx:{state:'running', currentTime:1}, sources:{1:{audioQueue}}};
}

test('only continuous scheduled output on the current clock protects a translation', () => {
  const packet = (_startTime, _duration) => ({_startTime, _duration});
  const past = packet(0.25, 0.25);
  const playing = packet(0.875, 0.25);
  const queued = packet(1.125, 0.125);
  const later = packet(1.5, 0.25);
  const ctx = context(past, playing, queued, later);
  ctx.sources[1].bufQueue = [later]; // not yet scheduled
  assert.equal(scheduledLeadMs(ctx), 250);
  assert.equal(scheduledLeadMs(context(past, later)), 0);
  assert.equal(scheduledLeadMs(context()), 0);
  assert.equal(scheduledLeadMs(context(past)), 0);
  assert.equal(ctx.sources[1].audioQueue.length, 4);
});

test('unavailable or ambiguous OpenAL timing skips the wait', () => {
  const paused = context();
  paused.sources[1].state = 0x1013;
  const suspended = context();
  suspended.audioCtx.state = 'suspended';
  const multiple = context();
  multiple.sources[2] = {};
  for (const ctx of [undefined, {}, paused, suspended, multiple, context({}),
    context({_startTime:0, _duration:Infinity}), context({_startTime:0, _duration:-1})])
    assert.equal(scheduledLeadMs(ctx), null);
});

function fixture(leadMs, overshoot = 0) {
  let clock = 0;
  const delays = [];
  const pacer = createTranslationPacer(leadMs, {
    now:() => clock,
    async wait(ms) { delays.push(ms); clock += ms + overshoot; }
  });
  const controller = new AbortController();
  return {pacer, delays, advance:ms => { clock += ms; },
    run:(at = 0) => pacer.beforeTranslate(controller.signal, at)};
}

test('the first low reading starts a wait and recovery needs more than one field', async () => {
  const lead = [17, 16, 17, 29, 30, 19, null, NaN];
  const {pacer, run, delays} = fixture(() => lead.shift());
  await run(null);
  assert.equal(lead.length, 8);
  await run();
  assert.deepEqual(delays, []);
  await run();
  assert.deepEqual(delays, [12, 12, 12]);
  await run();
  await run();
  await run();
  assert.equal(lead.length, 0);
  assert.deepEqual(pacer.metrics(), {pauses:3, waitedMs:36});
});

test('an empty queue cannot indefinitely block a slice or renew the session budget', async () => {
  const {pacer, run, delays} = fixture(() => 0);
  await run();
  assert.equal(pacer.metrics().waitedMs, 96);
  for (let i = 0; i < 45; ++i) {
    await run(i * 96);
  }
  assert.equal(pacer.metrics().waitedMs, 3500);
  assert.equal(delays.at(-1), 8);
});

test('use elapsed time for late wakes and stop waiting at the original deadline', async () => {
  const {pacer, run, advance, delays} = fixture(() => 0, 150);
  await run();
  assert.deepEqual(delays, [12]);
  assert.equal(pacer.metrics().waitedMs, 162);
  advance(4833);
  await run(4995);
  await run();
  assert.deepEqual(delays, [12, 5]);
});

test('retirement interrupts a real timer and cannot read the queue again', async () => {
  const controller = new AbortController();
  const {signal} = controller;
  let reads = 0;
  const pacer = createTranslationPacer(() => { ++reads; return 0; });
  const pending = pacer.beforeTranslate(signal, performance.now());
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  controller.abort();
  await pending;
  await pacer.beforeTranslate(signal, performance.now());
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(reads, 1);
});

test('a late planner import cannot restart an expired restore window', async () => {
  const {pacer, run, advance} = fixture(() => assert.fail('read after the deadline'));
  advance(6000);
  await run(1000);
  assert.equal(pacer.metrics().pauses, 0);
});

test('pausing during recovery immediately releases the next translation slice', async () => {
  let playing = true;
  const pacer = createTranslationPacer(() => playing ? 0 : null, {
    now:() => 10,
    async wait() { playing = false; }
  });
  await pacer.beforeTranslate(new AbortController().signal, 10);
  assert.equal(pacer.metrics().pauses, 1);
});
