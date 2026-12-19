// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createRegionQueue} from '../browser/region-queue.js';
import {regionSession} from '../browser/region-session.js';

const body = {bytes:Uint8Array.of(0, 97, 115, 109), entries:[4, 16], layout:301,
  members:[{ranges:[[4, 12], [24, 32]], hash:'12345678aaaabbbb'},
    {ranges:[[16, 24]], hash:'0102030405060708'}]};
const bases = [1024, 64];
function engine() {
  const calls = [];
  return {
    calls, HEAPU8:new Uint8Array(2048),
    _malloc(size) { calls.push(['malloc', size]); return 8; },
    _free(ptr) { calls.push(['free', ptr]); },
    _DolphinWeb_AotQueueRegion(...args) { calls.push(['submit', ...args]); }
  };
}

test('one aligned transfer owns the input bytes only until the synchronous copy', () => {
  const core = engine(), charges = [];
  const queue = createRegionQueue(core, (...args) => { charges.push(args); return 60; });
  assert.equal(queue.push(body, bases), true);
  assert.deepEqual(core.calls, [['malloc', 60], ['submit', 64, 4, 8, 2, 16, 3, 40, 2, 301, ...bases],
    ['free', 8]]);
  assert.deepEqual([...new Uint32Array(core.HEAPU8.buffer, 8, 14)],
    [4, 16, 4, 12, 24, 32, 16, 24, 2, 0xaaaabbbb, 0x12345678, 1, 0x05060708, 0x01020304]);
  assert.deepEqual(core.HEAPU8.slice(64, 68), body.bytes);
  queue.push(body, bases);
  assert.deepEqual(charges, [[0,0,0,4,2,3,2],[1,2,60,4,2,3,2]]);
  assert.deepEqual(queue.snapshot(), {modules:2, bytes:120, codeBytes:8, entries:4, invalid:0, declined:0});
});

test('invalid metadata, exhausted quota and allocation failure never submit', () => {
  const core = engine();
  const queue = createRegionQueue(core, () => 60);
  for (const change of [{layout:0}, {entries:[1,4]}, {entries:[-4,4]}, {entries:[0x100000000,4]},
    {members:[{ranges:[[4,8]],hash:'broken'}]}, {members:[]}, {bytes:[0,1,2,3]},
    {members:[{...body.members[0],ranges:[[4,8],[32,24]]}, body.members[1]]}])
    assert.equal(queue.push({...body, ...change}, bases), false);
  assert.equal(queue.snapshot().invalid, 8);
  const limited = createRegionQueue(core, () => 0);
  assert.equal(limited.push(body, bases), false);
  assert.equal(limited.snapshot().declined, 1);
  assert.deepEqual(core.calls, []);
  core._malloc = () => 0;
  queue.push(body, bases);
  assert.equal(queue.snapshot().invalid, 9);
  assert.deepEqual(core.calls, []);
});

test('the transfer is freed even on an engine exception', () => {
  const core = engine();
  core._DolphinWeb_AotQueueRegion = () => { throw Error('interrupted'); };
  const queue = createRegionQueue(core, () => 60);
  assert.throws(() => queue.push(body, bases), /interrupted/);
  assert.deepEqual(core.calls, [['malloc',60], ['free',8]]);
  assert.equal(queue.snapshot().modules, 0);
});

const done = {total:3, compiled:2, deferred:1, refused:0};
const totals = {modules:2, declined:0, invalid:0};
const prepared = {totals, done, stale:0};

test('completion and activation agree even when preparation ended after partial submission', async () => {
  for (const result of [undefined, {totals}, {...prepared, stale:1},
    {...prepared, totals:{...totals, modules:0, declined:2}},
    {...prepared, done:{...done, total:4}}, prepared]) {
    let calls = 0;
    const session = regionSession(() => false, () => result, () => ++calls);
    await delay(0);
    const ready = result === prepared;
    assert.equal(session.metrics().state, ready ? 'ready' : 'fallback');
    assert.equal(calls, Number(ready));
  }
  const session = regionSession(() => false, () => { throw Error('private'); }, assert.fail);
  await delay(0);
  assert.deepEqual(session.metrics(), {state:'failed'});
});

test('a JSPI command holds off activation and shutdown wins over late results', async () => {
  let busy = true, calls = 0;
  const session = regionSession(() => busy, () => prepared, () => ++calls);
  await delay(0);
  assert.equal(calls, 0);
  busy = false;
  await delay(25);
  assert.equal(calls, 1);
  const pending = Promise.withResolvers();
  let signal;
  const late = regionSession(() => false, s => { signal = s; return pending.promise; }, () => ++calls);
  late.close();
  late.close();
  assert.equal(signal.aborted, true);
  pending.resolve(prepared);
  await delay(0);
  assert.equal(calls, 1);
});

test('an early restore stops only scratch compilation, even before the first offer', async t => {
  const events = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else delete globalThis.Worker;
  });
  globalThis.Worker = class {
    postMessage() { events.push('offer'); }
    terminate() { events.push('stop'); }
  };
  for (const active of [false, true]) {
    events.length = 0;
    const disc = Promise.withResolvers();
    const session = regionSession(() => false, async (signal, access, warmup) => {
      if (active) warmup.offer(Uint8Array.of(1));
      await disc.promise;
      await access();
      warmup.offer(Uint8Array.of(2));
      return prepared;
    }, () => events.push('enable'));
    session.stopWarmup();
    session.stopWarmup();
    assert.deepEqual(events, active ? ['offer', 'stop'] : []);
    disc.resolve();
    await delay(0);
    assert.equal(session.metrics().state, 'ready');
    session.close();
    assert.deepEqual(events, active ? ['offer', 'stop', 'enable'] : ['enable']);
  }
});
