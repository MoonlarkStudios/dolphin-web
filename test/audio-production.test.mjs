// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createProduction, readProduction, sampleProduction} from './audio-delivery/production.js';
import {createTimeline, readTimeline} from './audio-delivery/timeline.js';

function fixture() {
  const heap = new SharedArrayBuffer(128);
  const main = new Uint32Array(heap, 20, 10);
  main.set([1, 7, 5, 900, 850, 50, 900, 888, 64, 104]);
  new Uint32Array(heap, 64, 6).set([11, 12, 13, 14, 15, 16]);
  new Uint32Array(heap, 104, 6).set([21, 22, 23, 24, 25, 26]);
  return {heap, main};
}

test('validate shared storage, pointer extents, alignment, version and disjoint FIFO blocks', () => {
  const {heap, main} = fixture();
  assert.throws(() => createProduction(new ArrayBuffer(128), 20), /shared/);
  for (const pointer of [0, -4, 21, 92, NaN, 2 ** 32])
    assert.throws(() => createProduction(heap, pointer), /address/);
  for (const size of [0, -1, 1.2, 2 ** 31])
    assert.throws(() => createProduction(heap, 20, size), /capacity/);
  for (const [dma, stream] of [[0, 104], [64, 98], [64, 108], [56, 104], [64, 84], [64, 64]]) {
    main.set([dma, stream], 8);
    assert.throws(() => createProduction(heap, 20), /address|Overlapping/);
  }
  main[0] = 2;
  assert.throws(() => createProduction(heap, 20), /version/);
});

test('sample both live FIFOs and preserve prior records when the log fills', () => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 2);
  const clone = structuredClone(production);
  assert.deepEqual(readProduction(production), []);
  assert.ok(sampleProduction(clone));
  const first = {epoch:7, pulls:5, requested:900, mixed:850, padded:50, handedOff:900, accepted:888,
    dma:{fresh:11, replayed:12, stale:13, skipped:14, published:15, dropped:16},
    stream:{fresh:21, replayed:22, stale:23, skipped:24, published:25, dropped:26}};
  assert.deepEqual(readProduction(production), [first]);
  Atomics.store(main, 2, 6);
  Atomics.store(production.dma, 4, 0xffffffff);
  assert.ok(sampleProduction(clone));
  Atomics.store(main, 2, 7);
  assert.equal(sampleProduction(clone), false);
  assert.deepEqual(readProduction(production), [first,
    {...first, pulls:6, dma:{...first.dma, published:0xffffffff}}]);
});

test('keep null slots while resetting and when the epoch changes mid-sample', t => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 3);
  Atomics.store(main, 1, 0x80000007);
  sampleProduction(production);
  Atomics.store(main, 1, 8);
  // Make the race deterministic by completing a reset between the FIFO reads.
  const load = Atomics.load;
  const hook = t.mock.method(Atomics, 'load', (view, index) => {
    const value = load(view, index);
    if (view === production.dma && index === 0) Atomics.store(main, 1, 9);
    return value;
  });
  sampleProduction(production);
  hook.mock.restore();
  sampleProduction(production);
  assert.deepEqual(readProduction(production).map(row => row?.epoch ?? null), [null, null, 9]);
});

test('meter publishes one production slot per quantum only when requested', async t => {
  let Meter;
  globalThis.AudioWorkletProcessor = class {};
  globalThis.registerProcessor = (name, processor) => { Meter = processor; };
  t.after(() => {
    delete globalThis.AudioWorkletProcessor;
    delete globalThis.registerProcessor;
    delete globalThis.currentFrame;
  });
  await import('./audio-delivery/meter.js?production');
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 2);
  const timeline = createTimeline(2);
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  const meter = options => new Meter({processorOptions:structuredClone({...options, stopped})});
  const render = (node, frame) => {
    globalThis.currentFrame = frame;
    return node.process([[]], [[new Float32Array(128)]],
      {renderFrame:Float32Array.from({length:128}, (_, i) => frame + i)});
  };
  assert.throws(() => meter({timeline:createTimeline(3), production}), /capacities/);
  assert.ok(render(meter({timeline:createTimeline(1)}), 0));
  assert.deepEqual(readProduction(production), []);
  const node = meter({timeline, production});
  assert.ok(render(node, 128));
  Atomics.store(main, 1, 0x80000007);
  assert.ok(render(node, 256));
  assert.equal(render(node, 384), false);
  const {records, overflow} = readTimeline(timeline);
  assert.equal(overflow, true);
  assert.deepEqual(records.map(row => row.frame), [128, 256]);
  assert.deepEqual(readProduction(production).map(row => row?.epoch ?? null), [7, null]);
});
