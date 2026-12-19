// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Consumer, PREFILL, SHORTAGE, createRing, reset, snapshot, write} from './audio-delivery/ring.js';
import {Timeline, createTimeline, readTimeline} from './audio-delivery/timeline.js';

const pcm = (frames, value) => new Int16Array(2 * frames).fill(value);

function fixture(options, records = 64) {
  const ring = createRing(options);
  const trace = createTimeline(records);
  const consumer = new Consumer(ring.buffer, new Timeline(trace));
  const left = new Float32Array(128), right = new Float32Array(128);
  let frame = 48000;
  function render() {
    assert.equal(consumer.render(frame, left, right), true);
    frame += 128;
    const state = snapshot(ring);
    assert.equal(state.accepted, state.flushed + state.consumed + state.queued);
    assert.equal(state.rendered, state.delivered + state.prefill + state.shortage);
    assert.equal(state.delivered, state.signal + state.silent);
    return state;
  }
  return {ring, consumer, left, right, render, records:() => readTimeline(trace)};
}

test('38 ms prefill retains complete stereo frames and caps the reservoir at 56 ms', () => {
  const {ring, left, right, render, records} = fixture();
  const data = pcm(1823, 0);
  data.set([-32768, 32767, 0, -1, 1, 0]);
  assert.equal(write(ring, data), 1823);
  data.fill(42);
  const waiting = render();
  assert.equal(waiting.prefillFrames, 1824);
  assert.equal(waiting.prefill, 128);
  assert.equal(waiting.consumed, 0);
  assert.equal(waiting.queued, 1823);
  assert.equal(write(ring, pcm(2, 1), 1), 1);
  const playing = render();
  assert.deepEqual([...left.slice(0, 3)], [-1, 0, 1 / 32768]);
  assert.deepEqual([...right.slice(0, 3)], [32767 / 32768, -1 / 32768, 0]);
  assert.equal(playing.signal, 3);
  assert.equal(playing.silent, 125);
  assert.equal(write(ring, pcm(1024, 1)), 992);
  assert.equal(write(ring, pcm(1, 1)), 0);
  const full = snapshot(ring);
  assert.equal(full.capacity, 2688);
  assert.equal(full.peak, 2688);
  assert.equal(full.queued, 2688);
  assert.equal(full.rejected, 33);
  assert.deepEqual(records().records, [
    {frame:48000, frames:128, signal:false, flags:PREFILL, played:0, depth:1823, epoch:0},
    {frame:48128, frames:128, signal:true, flags:0, played:128, depth:1824, epoch:0}
  ]);
});

test('a partial final quantum zeroes the tail and starvation never triggers a second prefill', () => {
  const {ring, left, right, render, records} = fixture({capacityFrames:256, prefillMs:3});
  write(ring, pcm(144, 16384));
  render();
  render();
  for (const channel of [left, right]) {
    assert.ok(channel.slice(0, 16).every(x => x === .5));
    assert.ok(channel.slice(16).every(x => x === 0));
  }
  render();
  write(ring, pcm(1, -16384));
  const after = render();
  assert.equal(left[0], -.5);
  assert.equal(after.prefill, 0);
  assert.equal(after.shortage, 112 + 128 + 127);
  assert.deepEqual(records().records.map(r => [r.flags, r.played]),
    [[0, 128], [SHORTAGE, 16], [SHORTAGE, 0], [SHORTAGE, 1]]);
});

test('repeated paused resets flush old generations while retaining fresh writes before acknowledgement', () => {
  const {ring, left, right, render, records} = fixture({capacityFrames:256, prefillMs:3});
  write(ring, pcm(256, 32767));
  render();
  assert.equal(reset(ring), 1);
  assert.equal(write(ring, pcm(256, -32768)), 256);
  assert.equal(reset(ring), 2);
  assert.equal(write(ring, pcm(128, 8192)), 128);
  const pending = snapshot(ring);
  assert.equal(pending.ack, 0);
  assert.equal(pending.generation, 2);
  assert.equal(pending.queued, 128);
  assert.equal(pending.flushed, 384);
  const waiting = render();
  assert.equal(waiting.ack, 2);
  assert.equal(waiting.queued, 128);
  assert.ok(left.every(x => x === 0) && right.every(x => x === 0));
  write(ring, pcm(16, 0));
  const played = render();
  assert.ok(left.every(x => x === .25) && right.every(x => x === .25));
  assert.equal(played.resets, 2);
  assert.equal(played.rejected, 0);
  assert.equal(played.faults, 0);
  assert.deepEqual(records().records.map(r => [r.epoch, r.flags]), [[0, 0], [2, PREFILL], [2, 0]]);
});

test('a producer preempted across reset retries a slot reused by the consumer', t => {
  const {ring, consumer, left, right} = fixture({capacityFrames:128, prefillMs:0});
  write(ring, pcm(128, -32768));
  reset(ring);
  write(ring, pcm(128, 16384));
  const load = Atomics.load, firstAck = 9;
  let raced = false;
  const hook = t.mock.method(Atomics, 'load', (view, index) => {
    if (view === ring.words && index === firstAck && !raced) {
      raced = true;
      // Publish tick one, then start reusing slot zero. Its ack is for
      // generation one but its read head is still zero, 256 frames behind.
      consumer.render(0, left, right);
      Atomics.store(view, firstAck, 1);
    }
    return load(view, index);
  });
  const accepted = write(ring, pcm(128, 8192));
  hook.mock.restore();
  assert.ok(raced && left.every(x => x === .5));
  assert.equal(accepted, 128);
  consumer.render(128, left, right);
  assert.ok(left.every(x => x === .25));
  const state = snapshot(ring);
  assert.equal(state.consumed, 256);
  assert.equal(state.flushed, 128);
  assert.equal(state.rejected, 0);
  assert.equal(state.faults, 0);
});

test('unstable publication and impossible stable depths reject without moving the write head', t => {
  for (const unstable of [false, true]) {
    const {ring} = fixture({capacityFrames:128, prefillMs:0});
    const load = Atomics.load, ticks = 7, firstRead = 10;
    let reads = 0;
    const hook = t.mock.method(Atomics, 'load', (view, index) => {
      if (view === ring.words && !unstable && index === firstRead) return 1; // ahead of writer
      if (view === ring.words && unstable && index === ticks) {
        assert.ok(++reads <= 6, 'unbounded producer retry');
        return reads;
      }
      return load(view, index);
    });
    const accepted = write(ring, pcm(128, 1));
    if (!unstable) assert.throws(() => snapshot(ring), /Invalid delivery depth/);
    hook.mock.restore();
    const state = snapshot(ring);
    assert.equal(accepted, 0);
    assert.equal(state.accepted, 0);
    assert.equal(state.rejected, 128);
    assert.equal(state.faults, 1);
  }
});

test('a reset during a render suppresses the old quantum even if the same slots are reused', () => {
  const {ring, consumer, right, records} = fixture({capacityFrames:128, prefillMs:0});
  const left = Array(128).fill(0);
  write(ring, pcm(128, -32768));
  Object.defineProperty(left, 0, {configurable:true, set() {
    delete left[0];
    reset(ring);
    assert.equal(write(ring, pcm(128, 16384)), 128);
  }});
  assert.equal(consumer.render(0, left, right), true);
  assert.ok(left.every(x => x === 0) && right.every(x => x === 0));
  assert.equal(snapshot(ring).ack, 0);
  assert.equal(snapshot(ring).flushed, 128);
  assert.equal(consumer.render(128, left, right), true);
  assert.ok(left.every(x => x === .5) && right.every(x => x === .5));
  assert.equal(snapshot(ring).ack, 1);
  assert.deepEqual(records().records.map(r => [r.epoch, r.played]), [[0, 0], [1, 128]]);
});

test('zero-prefill OpenAL-sized queue preserves order across storage wrap and flags trace overflow', () => {
  const {ring, render, records, left} = fixture({capacityFrames:2816, prefillMs:0}, 32);
  assert.equal(render().shortage, 128);
  for (let i = 1; i <= 22; ++i) assert.equal(write(ring, pcm(128, i)), 128);
  for (let i = 1; i <= 64; ++i) {
    const state = render();
    assert.equal(state.queued, 2688);
    assert.ok(left.every(x => x === i / 32768));
    assert.equal(write(ring, pcm(128, 22 + i)), 128);
  }
  assert.equal(records().records.length, 32);
  assert.equal(records().overflow, true);
  assert.equal(snapshot(ring).faults, 33);
});

test('malformed configuration, stereo writes and unsupported quanta fail explicitly', () => {
  for (const options of [{capacityFrames:0}, {capacityFrames:256}, {prefillMs:-1}, {prefillMs:NaN}])
    assert.throws(() => createRing(options), /capacity or prefill/);
  const {ring, consumer, right} = fixture();
  for (const args of [[new Int16Array(1)], [new Uint16Array(2)], [pcm(1, 1), 2], [pcm(1, 1), -1]])
    assert.throws(() => write(ring, ...args), /stereo/);
  assert.equal(consumer.render(0, new Float32Array(64), right), false);
  assert.equal(snapshot(ring).faults, 1);
});

test('the worklet registers a 48 kHz stereo source on the AudioContext frame clock', async t => {
  let Processor;
  const globals = {sampleRate:44100, currentFrame:2 ** 32 + 128, AudioWorkletProcessor:class {},
    registerProcessor(name, type) { assert.equal(name, 'dolphin-delivery'); Processor = type; }};
  t.after(() => { for (const key of Object.keys(globals)) delete globalThis[key]; });
  Object.assign(globalThis, globals);
  await import('./audio-delivery/processor.js');
  const ring = createRing({prefillMs:0});
  const timeline = createTimeline(1);
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  const options = {processorOptions:{buffer:ring.buffer, timeline, stopped}};
  assert.throws(() => new Processor(options), /48 kHz/);
  globalThis.sampleRate = 48000;
  const worker = new Processor(options);
  write(ring, pcm(1, -32768));
  const outputs = [[new Float32Array(128), new Float32Array(128)]];
  const renderFrame = Array.from({length:128}, (_, i) => globals.currentFrame + i);
  assert.equal(worker.process([], outputs, {renderFrame}), true);
  assert.equal(outputs[0][0][0], -1);
  assert.equal(readTimeline(timeline).records[0].frame, globals.currentFrame);
  Atomics.store(stopped, 0, 1);
  assert.equal(worker.process([], outputs), false);
  assert.equal(readTimeline(timeline).overflow, false);
});
