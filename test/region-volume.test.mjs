// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planMountedDisc} from '../emulatorjs/region-volume.js';

function fixture(first, read) {
  const calls = [];
  let closed = 0;
  const controller = new AbortController();
  const core = {
    HEAPU8:new Uint8Array(new SharedArrayBuffer(512 << 10)),
    _GetDataSize:() => 1 << 30,
    _ReadDisc(offset, size, ptr) {
      calls.push(['read', offset, size, ptr]);
      core.HEAPU8.fill((offset >>> 18) + 1, ptr, ptr + size);
      return read ? read(size, controller) : size;
    },
    _malloc:size => { calls.push(['alloc', size]); return 64; },
    _free:ptr => calls.push(['free', ptr])
  };
  const worker = {
    postMessage(data, transfer) {
      const message = structuredClone(data, {transfer});
      queueMicrotask(() => first(message, value => worker.onmessage({data:value})));
    },
    terminate() { ++closed; }
  };
  return {
    controller, calls, core, closed:() => closed,
    run:(timeout, reuse) => planMountedDisc(core, controller.signal, () => worker, timeout, reuse)
  };
}

test('logical disc chunks use bounded scratch space and transfer an owned array', async () => {
  const chunk = 256 << 10;
  let bytes;
  const f = fixture((message, reply) => {
    if (message.size) return reply({type:'read', offset:chunk, length:chunk + 9});
    bytes = message;
    reply({type:'done', result:{plan:42}});
  });
  assert.deepEqual(await f.run(), {plan:42});
  assert.deepEqual(f.calls, [['alloc',chunk], ['read',chunk,chunk,64], ['free',64],
    ['alloc',9], ['read',chunk * 2,9,64], ['free',64]]);
  assert.equal(bytes.length, chunk + 9);
  assert.ok(bytes.buffer instanceof ArrayBuffer);
  assert.equal(bytes[0], 2);
  assert.equal(bytes.at(-1), 3);
  assert.equal(f.closed(), 1);
});

test('the planner waits for the saved module lookup and learns its result', async () => {
  for (const reuse of [async key => key === 'disc', async () => false, undefined]) {
    const answers = [];
    const f = fixture((message, reply) => {
      if (message.size) return reply({type:'key', discKey:'disc'});
      answers.push(message);
      reply({type:'done', result:{discKey:'disc', plan:message ? undefined : 42}});
    });
    const found = Boolean(await reuse?.('disc'));
    assert.deepEqual(await f.run(undefined, reuse), {discKey:'disc', plan:found ? undefined : 42});
    assert.deepEqual(answers, [found]);
    assert.equal(f.closed(), 1);
  }
});

test('planner rejects invalid volume requests before allocating', async () => {
  for (const [offset, length] of [[-1,1], [1,-1], [1.5,1], [0,NaN], [0,25 << 20], [1 << 30,1]]) {
    const f = fixture((_, reply) => reply({type:'read', offset, length}));
    await assert.rejects(f.run(), /interrupted/);
    assert.deepEqual(f.calls, []);
    assert.equal(f.closed(), 1);
  }
  const missing = fixture(assert.fail);
  missing.core._GetDataSize = () => 0;
  assert.equal(await missing.run(), undefined);
  assert.equal(missing.closed(), 0);
});

test('short reads, cancellation and timeouts terminate the planner and free the buffer', async () => {
  const request = (_, reply) => reply({type:'read', offset:0, length:1 << 20});
  for (const read of [size => size - 1, (size, controller) => { controller.abort(); return size; }]) {
    const f = fixture(request, read);
    await assert.rejects(f.run(), /Incomplete|interrupted/);
    assert.deepEqual(f.calls.map(([kind]) => kind), ['alloc','read','free']);
    assert.equal(f.closed(), 1);
  }
  const timeout = fixture(() => {});
  await assert.rejects(timeout.run(1), /interrupted/);
  assert.equal(timeout.closed(), 1);
  const retired = fixture(assert.fail);
  retired.controller.abort();
  await assert.rejects(retired.run(), {name:'AbortError'});
  assert.equal(retired.closed(), 0);
});
