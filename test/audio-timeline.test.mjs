// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTimeline, readTimeline, signalOf, Timeline} from './audio-delivery/timeline.js';

test('each published prefix is independent and overflow never replaces older quanta', () => {
  const buffer = createTimeline(2);
  const writer = new Timeline(buffer);
  const start = 2 ** 32 + 7;
  assert.deepEqual(readTimeline(buffer), {records:[], overflow:false});
  assert.ok(writer.write(start, 64, true, 2, 37, 37, 5));
  const first = readTimeline(buffer);
  assert.ok(writer.write(start + 64, 256, false, 1, 0, 17, 6));
  const full = readTimeline(buffer);
  assert.deepEqual(first, {records:[
    {frame:start, frames:64, signal:true, flags:2, played:37, depth:37, epoch:5}
  ], overflow:false});
  assert.deepEqual(full, {records:[...first.records,
    {frame:start + 64, frames:256, signal:false, flags:1, played:0, depth:17, epoch:6}
  ], overflow:false});
  assert.equal(writer.write(start + 320, 128, true), false);
  assert.deepEqual(readTimeline(buffer), {...full, overflow:true});
});

test('the default holds 30 seconds at 48 kHz with 64-frame quanta', () => {
  const buffer = createTimeline();
  const writer = new Timeline(buffer);
  for (let frame = 0; frame < 30 * 48000; frame += 64) assert.ok(writer.write(frame, 64, false));
  const {records, overflow} = readTimeline(buffer);
  assert.equal(overflow, false);
  assert.equal(records.length, 22500);
  assert.deepEqual(records.at(-1), {frame:1439936, frames:64, signal:false,
    flags:0, played:64, depth:0, epoch:0});
});

test('reject invalid capacities, private storage and impossible publication counts', () => {
  for (const capacity of [0, -1, 1.5, Infinity, 2 ** 31])
    assert.throws(() => createTimeline(capacity), /capacity/);
  assert.throws(() => new Timeline(new ArrayBuffer(64)), /shared/);
  assert.throws(() => new Timeline(new SharedArrayBuffer(65)), /capacity/);
  const buffer = createTimeline(1);
  Atomics.store(new Int32Array(buffer), 0, 2);
  assert.throws(() => readTimeline(buffer), /count/);
});

test('signal detection uses the strict absolute threshold in either channel', () => {
  assert.equal(signalOf([]), false);
  const quiet = new Float64Array([0, 1e-5, -1e-5]);
  assert.equal(signalOf([quiet, quiet]), false);
  assert.equal(signalOf([new Float32Array([0.000011])]), true);
  assert.equal(signalOf([quiet, new Float32Array([0, 0, -0.000011])]), true);
});

test('the silent meter distinguishes disconnect, connected silence and post-gain signal', async t => {
  let Meter;
  globalThis.AudioWorkletProcessor = class {};
  globalThis.registerProcessor = (name, processor) => {
    assert.equal(name, 'delivery-meter');
    Meter = processor;
  };
  t.after(() => {
    delete globalThis.AudioWorkletProcessor;
    delete globalThis.registerProcessor;
    delete globalThis.currentFrame;
  });
  await import('./audio-delivery/meter.js');
  const timeline = createTimeline(3);
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  const meter = new Meter({processorOptions:{timeline, stopped}});
  const render = (frame, frames, input) => {
    globalThis.currentFrame = frame;
    const output = [new Float32Array(frames).fill(1), new Float32Array(frames).fill(1)];
    const renderFrame = Float32Array.from({length:frames}, (_, i) => frame + i);
    const active = meter.process([input], [output], {renderFrame});
    for (const channel of output) assert.ok(channel.every(sample => sample === 0));
    return active;
  };
  assert.ok(render(0, 64, []));
  assert.ok(render(64, 128, [new Float32Array(128)]));
  const right = new Float32Array(256);
  right[255] = -0.25;
  assert.ok(render(192, 256, [new Float32Array(256), right]));
  assert.equal(right[255], -0.25);
  Atomics.store(stopped, 0, 1);
  assert.equal(meter.process([], []), false);
  Atomics.store(stopped, 0, 0);
  assert.equal(render(448, 128, []), false);
  assert.deepEqual(readTimeline(timeline), {records:[
    {frame:0, frames:64, signal:false, flags:0, played:0, depth:0, epoch:0},
    {frame:64, frames:128, signal:false, flags:0, played:128, depth:0, epoch:0},
    {frame:192, frames:256, signal:true, flags:0, played:256, depth:0, epoch:0}
  ], overflow:true});
});
