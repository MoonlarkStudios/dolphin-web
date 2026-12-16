// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {traceMixer} from './audio-mixer.mjs';
import {traceStalls} from './admission-stalls.mjs';
import {installReserve, traceReserve} from './audio-reserve.mjs';

test('only the matching window borrows the mixer cap, never the rate or surplus policy', () => {
  const header = new Int32Array([7, 1]);
  let now = 0;
  const producer = {
    rateControl:false, ringLowMs:null, ring:{header}, startFrames:2400,
    mixerBounds(core) {
      if (!this.rateControl) return null;
      assert.notEqual(this, producer);
      assert.equal(this.ringLowMs, 40);
      assert.equal(producer.rateControl, false);
      return {maxFrames:core.limit, minFrames:3000};
    }
  };
  installReserve(producer, epoch => epoch === 8 && now < 5000, {EPOCH:0, STATE:1}, 1);
  const bound = (limit, fill) => producer.mixerBounds({audioQueuedFifoMs:() => 0, limit}, fill);
  assert.equal(bound(0, 0), null);
  header[0] = 8;
  assert.deepEqual(bound(1920, 0), {maxFrames:2400});
  assert.deepEqual(bound(0, 2048), {maxFrames:352});
  header[1] = 2;
  assert.deepEqual(bound(0, 2048), {maxFrames:0});
  now = 4999;
  assert.deepEqual(bound(480, 1920), {maxFrames:480});
  for (const bad of [-1, NaN, Infinity, undefined]) assert.throws(() => bound(bad, 1920));
  assert.throws(() => producer.mixerBounds({}, 1920), /settings/);
  now = 5000;
  assert.equal(bound(0, 1920), null);
  assert.equal(producer.ringLowMs, null);
  assert.equal(producer.rateControl, false);
});

test('reserve injection requires exactly one traced runtime', () => {
  const raw = readFileSync('browser/runtime.js', 'utf8');
  const source = traceStalls(traceMixer(raw, 'reserve'));
  assert.match(traceReserve(source), /installReserve\(producer, epoch => startup.active/);
  for (const input of [raw, source + source, traceReserve(source)])
    assert.throws(() => traceReserve(input), /reserve source/);
});
