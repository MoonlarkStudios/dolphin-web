import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capturePNG, createReplay, startDolphinGPU } from '../emulatorjs/gpu.js';
import { commandQueue, requestReplayReset, resetReplay } from '../browser/control.js';
import { summarizePresentation } from './presentation.mjs';

const bytes = 640 * 480 * 4;
test('a sibling display worker forwards the shared ring without a Libretro pixel address', async () => {
  const host = new EventTarget(), messages = [];
  let renderer;
  class Replay {
    constructor() { renderer = this; }
    postMessage(message) { messages.push(message.type); }
    terminate() { messages.push('stop'); }
  }
  const session = createReplay(new Uint8Array(new SharedArrayBuffer(8)), [host], assert.fail, {
    display:{transferControlToOffscreen:() => new ArrayBuffer(1)}, WorkerClass:Replay
  });
  renderer.onmessage({data:{type:'ready', direct:true, features:3}});
  assert.equal(await session.ready, 3);
  const ring = () => host.dispatchEvent(new MessageEvent('message', {data:{type:'webgpu-cmd-ring'}}));
  ring();
  session.stop();
  ring();
  assert.deepEqual(messages, ['init', 'webgpu-cmd-ring', 'stop']);
});

function fixture(enable = () => 16, display = null, diagnostics = true) {
  const threads = [new EventTarget(), new EventTarget()];
  const runtime = {
    PThread:{runningWorkers:[threads[0]], unusedWorkers:[threads[1]]},
    HEAPU8:new Uint8Array(new SharedArrayBuffer(bytes + 16)),
    _DolphinWeb_EnableWebGPU:enable
  };
  const messages = [], errors = [];
  let worker, stops = 0;
  class Replay {
    constructor() { worker = this; }
    postMessage(data, transfer) { messages.push(structuredClone(data, {transfer})); }
    terminate() { ++stops; }
  }
  const ready = startDolphinGPU(runtime, error => errors.push(error), {WorkerClass:Replay, display, diagnostics});
  const send = data => worker.onmessage({data:{direct:display !== null, ...data}});
  return {ready, runtime, threads, messages, errors, send, stops:() => stops};
}

test('stopping before device readiness settles startup once and ignores late messages', async () => {
  const f = fixture();
  f.runtime.presentation.stop();
  f.send({type:'ready', features:1});
  f.runtime.presentation.stop();
  await assert.rejects(f.ready, /stopped before startup/);
  assert.equal(f.runtime.presentation.stats.active, false);
  assert.equal(f.stops(), 1);
  assert.deepEqual(f.errors, []);
});

test('direct playback can run and restore without a timing probe', async () => {
  const f = fixture(() => 16, {transferControlToOffscreen:() => new ArrayBuffer(8)}, false);
  assert.equal(f.messages[0].diagnostics, false);
  f.send({type:'ready', features:1});
  await f.ready;
  const {presentation} = f.runtime;
  assert.throws(() => presentation.observe(() => {}), /probe unavailable/);
  await assert.rejects(presentation.flush(), /barrier unavailable/);
  presentation.reset();
  assert.deepEqual(f.messages[1], {type:'restore', epoch:1});
  assert.equal(presentation.stats.appliedEpoch, 0);
  presentation.reset();
  for (const epoch of [1, 3, '2']) f.send({type:'restore-applied', epoch});
  assert.equal(presentation.stats.appliedEpoch, 0);
  assert.equal(presentation.stats.firstAppliedAt, undefined);
  f.send({type:'restore-applied', epoch:2});
  assert.ok(Number.isFinite(presentation.stats.firstAppliedAt));
  assert.equal(presentation.stats.appliedEpoch, 2);
  assert.equal(presentation.stats.frames, 0);
  assert.equal(presentation.stats.active, true);
  presentation.reset();
  presentation.stop();
  f.send({type:'restore-applied', epoch:3});
  assert.equal(presentation.stats.appliedEpoch, 2);
});

test('the direct host holds field admission and a queued pause through a delayed replay reset', async () => {
  const f = fixture(() => 16, {transferControlToOffscreen:() => new ArrayBuffer(8)}, false);
  f.send({type:'ready', features:1});
  await f.ready;
  const {presentation} = f.runtime;
  const requested = Promise.withResolvers();
  const host = {postMessage(message, transfer) {
    requested.resolve(structuredClone(message, {transfer}).restored);
  }};
  const events = [];
  const queue = commandQueue(async command => {
    if (command === 'load') await requestReplayReset(host);
    events.push(command);
  });
  const loaded = queue.submit('load');
  const paused = queue.submit('pause');
  const reply = await requested.promise;
  resetReplay(presentation, reply);
  f.send({type:'restore-applied', epoch:2});
  await new Promise(setImmediate);
  assert.ok(queue.busy);
  assert.deepEqual(events, []);
  f.send({type:'restore-applied', epoch:1});
  await Promise.all([loaded, paused]);
  assert.deepEqual(events, ['load', 'pause']);
  assert.equal(queue.busy, false);
  assert.equal(presentation.stats.frames, 0);
  presentation.stop();
});

test('reset observers see core acceptance, the matching worker reset and shutdown once', async () => {
  const f = fixture(() => 16, {transferControlToOffscreen:() => new ArrayBuffer(8)}, false);
  f.send({type:'ready', features:1});
  await f.ready;
  const {presentation} = f.runtime;
  const changes = [];
  presentation.resetEvents.addEventListener('change', () => {
    const {active, epoch, appliedEpoch} = presentation.stats;
    changes.push([active, epoch, appliedEpoch]);
  });
  presentation.reset();
  presentation.reset();
  for (const epoch of [1, 3, '2', 2, 2]) f.send({type:'restore-applied', epoch});
  f.send({type:'presented', epoch:2, serial:1});
  presentation.stop();
  presentation.stop();
  presentation.reset();
  f.send({type:'restore-applied', epoch:2});
  assert.deepEqual(changes, [[true, 1, 0], [true, 2, 0], [true, 2, 2], [false, 2, 2]]);
  assert.deepEqual(f.errors, []);
});

test('direct mode transfers the canvas once and receives only counters across state loads', async () => {
  // A transferable stands in for OffscreenCanvas in Node.
  const surface = new ArrayBuffer(8);
  const f = fixture((_, direct) => direct === 1 ? 16 : 0, {transferControlToOffscreen:() => surface});
  assert.equal(surface.byteLength, 0);
  assert.equal(f.messages[0].canvas.byteLength, 8);
  f.send({type:'ready', features:1});
  await f.ready;
  const samples = [];
  f.runtime.presentation.observe((kind, at) => samples.push([kind, at]));
  const show = (epoch, serial) => f.send({type:'presented', epoch, serial, draws:serial * 12,
    kind:'new', at:serial * 10, dropped:serial});
  show(0, 1);
  f.runtime.presentation.reset();
  show(0, 2);
  show(1, 4);
  show(1, 3);
  assert.equal(f.runtime.presentation.stats.frames, 2);
  assert.equal(f.runtime.presentation.stats.readbacks, 0);
  assert.equal(f.runtime.presentation.stats.draws, 48);
  assert.equal(f.runtime.presentation.stats.dropped, 4);
  assert.deepEqual(samples, [['new', 10], ['new', 40]]);
  assert.deepEqual(f.messages.map(m => m.type), ['init', 'restore']);
  f.send({type:'frame', pixels:new ArrayBuffer(bytes)});
  assert.equal(f.stops(), 1);
  assert.match(f.errors[0].message, /Unexpected presentation mode/);
});

test('a delayed in-window submission arrives before the barrier, later timestamps stay excluded', async () => {
  const f = fixture(() => 16, {transferControlToOffscreen:() => new ArrayBuffer(8)});
  f.send({type:'ready', features:1});
  await f.ready;
  const frames = [];
  f.runtime.presentation.observe((kind, at) => frames.push({kind, at}));
  const completion = f.runtime.presentation.flush().then(() => summarizePresentation({from:0, to:100, frames}));
  const barrier = f.messages.at(-1);
  assert.equal(barrier.type, 'presentation-barrier');
  f.send({...barrier, id:0});
  await new Promise(resolve => setImmediate(resolve));
  for (const [serial, at] of [[1, 50], [2, 92], [3, 101]])
    f.send({type:'presented', kind:'new', epoch:0, serial, at});
  f.send(barrier);
  const result = await completion;
  assert.equal(result.new, 2);
  assert.equal(result.longestMs, 50);
  const stopped = f.runtime.presentation.flush();
  f.runtime.presentation.stop();
  await assert.rejects(stopped, /replay stopped/);
});

test('the GPU worker must confirm the requested mode before enabling the core', async () => {
  const f = fixture();
  f.send({type:'ready', features:1, direct:true});
  await assert.rejects(f.ready, /mode mismatch/);
  assert.equal(f.stops(), 1);
});

test('direct screenshot returns GameManager bytes and reports a failed PNG encode', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const canvas = {toBlob(callback, type) {
    assert.equal(type, 'image/png');
    callback(new Blob([bytes]));
  }};
  assert.deepEqual(await capturePNG(canvas), bytes);
  await assert.rejects(capturePNG({toBlob:callback => callback(null)}), /capture failed/);
});

test('WebGPU starts before command relay and releases every pthread listener on stop', async () => {
  let mask;
  const f = fixture(features => { mask = features; return 16; });
  assert.equal(f.messages[0].type, 'init');
  new Uint8Array(f.messages[0].memory)[0] = 42;
  assert.equal(f.runtime.HEAPU8[0], 42);
  f.send({type:'ready', features:3});
  await f.ready;
  assert.equal(mask, 3);
  const publish = type => f.threads.forEach(thread => thread.dispatchEvent(new MessageEvent('message', {data:{type}})));
  publish('unrelated');
  publish('webgpu-cmd-ring');
  f.runtime.presentation.stop();
  f.runtime.presentation.stop();
  publish('webgpu-cmd-ring');
  assert.deepEqual(f.messages.map(m => m.type), ['init', 'webgpu-cmd-ring', 'webgpu-cmd-ring']);
  assert.equal(f.stops(), 1);
  assert.equal(f.runtime.presentation.stats.active, false);
});

test('stale and out-of-order GPU frames are recycled without overwriting the new timeline', async () => {
  const f = fixture();
  f.send({type:'ready', features:1});
  await f.ready;
  function frame(epoch, serial) {
    const pixels = new Uint8Array(bytes);
    pixels[0] = serial;
    f.send({type:'frame', pixels:pixels.buffer, epoch, serial, slot:1, draws:serial * 10, presents:serial});
    assert.equal(pixels.buffer.byteLength, 0);
    assert.equal(f.messages.at(-1).type, 'recycle');
    assert.equal(f.messages.at(-1).slot, 1);
  }
  frame(0, 2);
  frame(0, 1);
  assert.equal(f.runtime.HEAPU8[16], 2);
  f.runtime.presentation.reset();
  assert.deepEqual(f.messages.at(-1), {type:'restore', epoch:1});
  frame(0, 3);
  assert.equal(f.runtime.HEAPU8[16], 2);
  frame(1, 4);
  assert.equal(f.runtime.HEAPU8[16], 4);
  assert.equal(f.runtime.presentation.stats.frames, 2);
  assert.equal(f.runtime.presentation.stats.draws, 40);
  f.runtime.presentation.stop();
});

test('a missing adapter or rejected framebuffer fails startup without a software fallback', async () => {
  for (const enable of [() => 0, () => 17, () => { throw Error('Missing export'); }]) {
    const f = fixture(enable);
    f.send({type:'ready', features:1});
    await assert.rejects(f.ready, /Core rejected renderer|Missing export/);
    assert.equal(f.stops(), 1);
  }
  const f = fixture();
  f.send({type:'failed', detail:'No hardware adapter'});
  await assert.rejects(f.ready, /No hardware adapter/);
  assert.equal(f.stops(), 1);
});

test('a lost device or malformed frame shuts down replay exactly once', async () => {
  for (const failure of [{type:'wgpu-device-lost', reason:'lost'}, {type:'frame', pixels:new ArrayBuffer(4)}]) {
    const f = fixture();
    f.send({type:'ready', features:1});
    await f.ready;
    f.send(failure);
    f.send(failure);
    assert.equal(f.stops(), 1);
    assert.equal(f.errors.length, 1);
    assert.equal(f.runtime.presentation.stats.active, false);
  }
});

test('a second acknowledged reset keeps the first restore time for late subscribers', async () => {
  const f = fixture(() => 16, {transferControlToOffscreen:() => new ArrayBuffer(8)}, false);
  f.send({type:'ready', features:1});
  await f.ready;
  const {presentation} = f.runtime;
  const {stats} = presentation;
  presentation.reset();
  f.send({type:'restore-applied', epoch:1});
  const {firstAppliedAt} = stats;
  assert.ok(Number.isFinite(firstAppliedAt));
  presentation.reset();
  f.send({type:'restore-applied', epoch:2});
  assert.equal(stats.appliedEpoch, 2);
  assert.equal(stats.firstAppliedAt, firstAppliedAt);
  presentation.stop();
});
