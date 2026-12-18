// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizeXfb, validateXfb} from './guest-xfb.mjs';

function capture() {
  const recording = {
    boundaries:Array.from({length:7}, (_, i) => [20 + i, 0, 0, 0, 0]).flat(),
    xfb:[
      21, 1, 3, 5, // fresh A, next A
      22, 0, 3, 4, // repeated A, next B already copied
      23, 0, 0, 3, // fresh B, next A submitted later
      24, 1, 0, 2, // fresh A, next C in publication gap
      25, 1, 0, 1, // fresh C, next D already queued
      26, 1, 0, 6  // fresh D, capture ends
    ]
  };
  const intervals = Array.from({length:6}, (_, i) => ({
    picture:{kind:i === 1 ? 'duplicate' : 'fresh', sameTarget:i === 1, betweenSwaps:Number(i !== 2)}
  }));
  const group = (fields, noCopy) => ({fields, scanout:{noCopy, multipleCopies:0}});
  const thread = {pictures:{fresh:{fields:5}, duplicate:{fields:1}},
    repeatContext:{fresh:group(5, 1), duplicate:group(1, 0), spacing:{lastDuplicate:false}}};
  const run = () => summarizeXfb(recording, intervals, thread);
  return {recording, intervals, thread, run};
}

test('XFB outcomes distinguish unrelated copies, delayed decode and new submissions', () => {
  const {run, thread} = capture();
  const xfb = run();
  assert.deepEqual(xfb.duplicate, {fields:1, matched:0, otherOnly:1, noCopy:0,
    after:{missing:0, queued:0, uncertain:0, later:1},
    next:{missing:0, queued:0, uncertain:0, later:0, bySwap:1, same:0, tail:0}});
  assert.deepEqual(xfb.fresh, {fields:5, matched:4, otherOnly:0, noCopy:1,
    after:{missing:4, queued:0, uncertain:0, later:1},
    next:{missing:0, queued:1, uncertain:1, later:1, bySwap:0, same:1, tail:1}});
  assert.equal(validateXfb({...thread, xfb}), xfb);
});

test('XFB rejects missing, impossible or misaligned VI and swap observations', () => {
  for (const mutate of [
    w => w.pop(), w => w[0]++, w => w[1]++, w => {w[2] = 4;}, w => w[3]--,
    w => {w[2] = 0;}, w => w[5]++, w => {w[11] = 0;}, w => w[17]--,
    w => w[22]++, w => w[23]--, w => {w[23] = NaN;}
  ]) {
    const {recording, run} = capture();
    mutate(recording.xfb);
    assert.throws(run, /XFB/);
  }
});

test('saved XFB counts must match repeats, intervening copies and the final field', () => {
  for (const mutate of [
    g => g.fields++, g => g.matched++, g => g.after.later++, g => g.next.queued--,
    g => {g.noCopy--; g.otherOnly++;}, g => {g.next.bySwap++; g.next.same--;},
    g => {g.next.tail--; g.next.same++;}, g => {g.after.missing = null;}
  ]) {
    const {run, thread} = capture();
    const xfb = run();
    mutate(xfb.fresh);
    assert.throws(() => validateXfb({...thread, xfb}), /XFB/);
  }
});
