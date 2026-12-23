// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createProduction, observeWriters, readProduction, sampleProduction, stageNames} from './audio-delivery/production.js';
import {createTimeline, readTimeline} from './audio-delivery/timeline.js';

function fixture() {
  const heap = new SharedArrayBuffer(256);
  const main = new Uint32Array(heap, 20, 18);
  main.set([3, 7, 5, 900, 850, 50, 900, 888, 96, 128, 0xfffffffa, 156, 160, 164, 168, 172, 180, 1]);
  new Uint32Array(heap, 96, 6).set([11, 12, 13, 14, 15, 16]);
  new Uint32Array(heap, 128, 6).set([21, 22, 23, 24, 25, 26]);
  new Uint32Array(heap, 156, 8).set([2, 0x43, 1, 0x85, 3, 4, 5, 6]);
  return {heap, main};
}

test('validate shared storage, pointer extents, alignment, version and disjoint FIFO blocks', () => {
  const {heap, main} = fixture();
  assert.throws(() => createProduction(new ArrayBuffer(128), 20), /shared/);
  for (const pointer of [0, -4, 21, 188, NaN, 2 ** 32])
    assert.throws(() => createProduction(heap, pointer), /address/);
  for (const size of [0, -1, 1.2, 2 ** 31])
    assert.throws(() => createProduction(heap, 20, size), /capacity/);
  for (const index of [8, 9, 11, 12, 13, 14, 15, 16]) {
    const original = main[index];
    for (const pointer of [0, 93, 256, 64, 88, index === 8 ? 148 : 116, index === 15 ? 184 : 176]) {
      main[index] = pointer;
      assert.throws(() => createProduction(heap, 20), /address|Overlapping/);
    }
    main[index] = original;
  }
  main[0] = 2;
  assert.throws(() => createProduction(heap, 20), /version/);
});

test('the low nibble of each stable stamp indexes the native v3 stages', () => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 12);
  for (let i = 0; i < 12; ++i) {
    Atomics.store(main, 10, (i << 4) | i);
    sampleProduction(production);
  }
  assert.deepEqual(readProduction(production).map(r => stageNames[r.stamp & 15]),
    ['outside', 'waitSlot', 'padsProxy', 'pads', 'sync', 'outputProxy', 'present', 'demand', 'mix', 'handoff', 'resume', 'serviceProxy']);
});

test('bracket guest activity with credits inside both stage stamps and reject invalid values offline', t => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 4);
  const load = Atomics.load, order = [];
  const hook = t.mock.method(Atomics, 'load', (view, index) => {
    if (view === production.main && index === 10) order.push('stage');
    if (view === production.worker) order.push('worker');
    if (view === production.slot) order.push('credits');
    if (view === production.guest) order.push('guest');
    return load(view, index);
  });
  sampleProduction(production);
  hook.mock.restore();
  assert.deepEqual(order, ['stage', 'worker', 'credits', 'guest', 'credits', 'worker', 'stage']);
  const slot = new Uint32Array(heap, main[11], 1);
  for (const value of [1, 0]) {
    Atomics.store(slot, 0, value);
    sampleProduction(production);
  }
  assert.deepEqual(readProduction(production).map(r => r.credits), [2, 1, 0]);
  Atomics.store(slot, 0, 3);
  assert.ok(sampleProduction(production));
  assert.throws(() => readProduction(production), /Invalid field credits/);
});

test('sample both live FIFOs and preserve prior records when the log fills', () => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 2);
  const clone = structuredClone(production);
  assert.deepEqual(readProduction(production), []);
  assert.ok(sampleProduction(clone));
  const first = {epoch:7, stamp:0xfffffffa, credits:2, pulls:5, requested:900,
    mixed:850, padded:50, handedOff:900, accepted:888, worker:0x43, ticks:1, guest:0x85, guarded:true,
    dma:{fresh:11, replayed:12, stale:13, skipped:14, published:15, dropped:16, withheld:3, allowed:4},
    stream:{fresh:21, replayed:22, stale:23, skipped:24, published:25, dropped:26, withheld:5, allowed:6}};
  assert.deepEqual(readProduction(production), [first]);
  Atomics.store(main, 2, 6);
  Atomics.store(main, 10, 0);
  Atomics.store(production.dma, 4, 0xffffffff);
  assert.ok(sampleProduction(clone));
  Atomics.store(main, 2, 7);
  assert.equal(sampleProduction(clone), false);
  assert.deepEqual(readProduction(production), [first,
    {...first, stamp:0, pulls:6, dma:{...first.dma, published:0xffffffff}}]);
});

// Make a concurrent change deterministic by applying it between FIFO reads.
function sampleDuring(t, production, change) {
  const load = Atomics.load;
  const hook = t.mock.method(Atomics, 'load', (view, index) => {
    const value = load(view, index);
    if (view === production.dma && index === 0) change();
    return value;
  });
  try {
    sampleProduction(production);
  } finally {
    hook.mock.restore();
  }
}

test('keep null slots while resetting and when the epoch changes mid-sample', t => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 3);
  Atomics.store(main, 1, 0x80000007);
  sampleProduction(production);
  Atomics.store(main, 1, 8);
  sampleDuring(t, production, () => Atomics.store(main, 1, 9));
  sampleProduction(production);
  assert.deepEqual(readProduction(production).map(row => row?.epoch ?? null), [null, null, 9]);
});

test('a transition invalidates only the stamp even if the stage repeats', t => {
  const {heap, main} = fixture();
  const production = createProduction(heap, 20, 3);
  sampleDuring(t, production, () => Atomics.store(main, 10, 0x1a));
  sampleDuring(t, production, () => Atomics.store(main, 10, 0x21));
  sampleProduction(production);
  const rows = readProduction(production);
  assert.deepEqual(rows.map(r => r.stamp), [null, null, 0x21]);
  assert.deepEqual(rows.map(r => r.accepted), [888, 888, 888]);
});

test('reject an unknown stage on either side of the sample during offline decoding', t => {
  for (const [before, after] of [[12, 0], [3, 0xffffffff], [15, 15]]) {
    const {heap, main} = fixture();
    const production = createProduction(heap, 20, 1);
    Atomics.store(main, 10, before);
    sampleDuring(t, production, () => Atomics.store(main, 10, after));
    assert.throws(() => readProduction(production), /Invalid production stage/);
  }
});

test('inactive phase overlays cannot mimic a stationary execution interval', () => {
  const p = createProduction(fixture().heap, 20, 1);
  const active = observeWriters(p);
  assert.ok(!active());
  Atomics.add(p.worker, 0, 16);
  assert.ok(!active());
  Atomics.add(p.guest, 0, 16);
  assert.ok(active());
  const again = observeWriters(p);
  Atomics.add(p.guest, 0, 16);
  assert.ok(!again());
});

test('a worker transition invalidates only the scheduling observation', t => {
  const {heap} = fixture();
  const p = createProduction(heap, 20, 2);
  sampleDuring(t, p, () => Atomics.store(p.worker, 0, 0x53));
  Atomics.store(p.ticks, 0, -1);
  sampleProduction(p);
  const [a, b] = readProduction(p);
  assert.equal(a.worker, null);
  assert.equal(a.stamp, b.stamp);
  assert.equal(a.guest, b.guest);
  assert.equal(b.worker, 0x53);
  assert.equal(b.ticks, -1);
});

test('a credit release during the guest read prevents full-slot attribution', t => {
  const {heap} = fixture();
  const p = createProduction(heap, 20, 1);
  const load = Atomics.load;
  const hook = t.mock.method(Atomics, 'load', (view, index) => {
    if (view === p.guest) Atomics.store(p.slot, 0, 1);
    return load(view, index);
  });
  sampleProduction(p);
  hook.mock.restore();
  assert.equal(readProduction(p)[0].stamp, null);
});

test('reject malformed worker, queue, guest and policy words offline', () => {
  for (const [view, index, value] of [
    ['worker', 0, 6], ['ticks', 0, -4], ['ticks', 0, 3], ['guest', 0, 10], ['main', 17, 2]
  ]) {
    const {heap} = fixture();
    const p = createProduction(heap, 20, 1);
    Atomics.store(p[view], index, value);
    sampleProduction(p);
    assert.throws(() => readProduction(p), /Invalid/);
  }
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
