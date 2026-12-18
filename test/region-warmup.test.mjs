// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {regionWarmup} from '../browser/region-warmup.js';

function setup() {
  const controller = new AbortController();
  const calls = [];
  let starts = 0, stops = 0;
  const worker = {
    postMessage(code, transfer) {
      calls.push(structuredClone(code, {transfer}));
      assert.equal(code.byteLength, 0);
    },
    terminate() { ++stops; }
  };
  const warmup = regionWarmup(controller.signal, () => { ++starts; return worker; });
  return {controller, worker, calls, warmup, counts:() => [starts, stops]};
}

test('warmup transfers only a private copy of one region and never detaches the source', () => {
  const {worker, calls, warmup, counts} = setup();
  for (const Type of [ArrayBuffer, SharedArrayBuffer]) {
    const heap = new Uint8Array(new Type(1024)).fill(17);
    const code = heap.subarray(4, 7);
    warmup.offer(code);
    assert.deepEqual([...code], [17, 17, 17]);
    heap.fill(42);
    const received = calls.at(-1);
    assert.ok(received.buffer instanceof ArrayBuffer);
    assert.equal(received.buffer.byteLength, 3);
    assert.deepEqual([...received], [17, 17, 17]);
    worker.onmessage({data:true});
  }
  assert.equal(warmup.completed(), 2);
  warmup.close();
  assert.deepEqual(counts(), [1, 1]);
});

test('a slow compiler skips excess regions and releases its byte budget in FIFO order', () => {
  const {worker, calls, warmup} = setup();
  const large = new Uint8Array(16 << 20), small = Uint8Array.of(1);
  warmup.offer(large);
  warmup.offer(small);
  assert.equal(calls.length, 1);
  worker.onmessage({data:true});
  for (let i = 0; i < 17; ++i) warmup.offer(small);
  assert.equal(calls.length, 17);
  worker.onmessage({data:true});
  warmup.offer(small);
  assert.equal(calls.length, 18);
  warmup.close();
});

test('worker loss, unsupported compilation or cancellation ends only speculative work', () => {
  for (const end of ['error', 'messageerror', 'failed', 'cancel', 'finish', 'send']) {
    const {worker, warmup, controller, counts} = setup();
    if (end === 'send') worker.postMessage = () => { throw Error('allocation failed'); };
    warmup.offer(Uint8Array.of(1));
    if (end === 'error') {
      const event = new Event('error', {cancelable:true});
      worker.onerror(event);
      assert.ok(event.defaultPrevented);
    }
    if (end === 'messageerror') worker.onmessageerror();
    if (end === 'failed') worker.onmessage({data:false});
    if (end === 'cancel') controller.abort();
    if (end === 'finish') warmup.close();
    assert.deepEqual(counts(), [1, 1]);
    worker.onmessage({data:true});
    warmup.offer(Uint8Array.of(2));
    warmup.close();
    assert.equal(warmup.completed(), 0);
    assert.deepEqual(counts(), [1, 1]);
  }
  const controller = new AbortController();
  let starts = 0;
  const spawn = () => { ++starts; throw Error('workers unavailable'); };
  const failed = regionWarmup(controller.signal, spawn);
  failed.offer(Uint8Array.of(1));
  failed.offer(Uint8Array.of(2));
  controller.abort();
  regionWarmup(controller.signal, spawn).offer(Uint8Array.of(3));
  assert.equal(starts, 1);
});

test('new offers cannot keep a stalled worker alive', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {warmup, counts} = setup();
  warmup.offer(Uint8Array.of(1));
  t.mock.timers.tick(1500);
  warmup.offer(Uint8Array.of(2));
  t.mock.timers.tick(500);
  assert.deepEqual(counts(), [1, 1]);
});
