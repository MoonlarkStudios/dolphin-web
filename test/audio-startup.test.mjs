// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sampleStartup, startupReport, observeController, observeWorklet} from './audio-startup.mjs';

function consumer() {
  const results = [];
  const processor = {port:{postMessage:message => results.push({...message})}};
  let frame = 4096;
  const left = new Float32Array(128), right = new Float32Array(128);
  function play({epoch=4, flushed=false, underrunFrames=0, prefill=false, signal=-1, advance=128} = {}) {
    const consumedFrames = flushed || prefill ? 0 : 128 - underrunFrames;
    right.fill(0);
    if (signal >= 0) right[signal] = 0.125;
    sampleStartup(processor, frame, left, right, {epoch, flushed, consumedFrames, underrunFrames}, 4096);
    frame += advance;
  }
  return {results, play};
}

function report() {
  const {play, results} = consumer();
  play({flushed:true});
  play({prefill:true});
  play({signal:17, underrunFrames:15});
  play({underrunFrames:128});
  play({signal:0});
  play({underrunFrames:128});
  for (let i = 6; i < 1874; ++i) play({signal:0});
  assert.equal(results.length, 0);
  play({signal:0});
  play({signal:0});
  assert.equal(results.length, 1);
  return {epoch:4, epochAck:4, report:results[0], mixer:{epoch:4, target:5760, skips:1,
    fills:2, waitMs:21.5, stepMs:0, slices:0, refilled:0}};
}

test('measure stereo signal, prefill and contiguous holes on the worklet clock', () => {
  const s = startupReport(2, report(), 'observe');
  assert.equal(s.frames, 240000);
  assert.equal(s.prefill, 256);
  assert.equal(s.firstSignal, 273);
  assert.equal(s.underruns, 3);
  assert.equal(s.underrunFrames, 271);
  assert.equal(s.afterSignal, 271);
  assert.equal(s.gaps, 2);
  assert.equal(s.longestGap, 143);
  assert.equal(s.longestQuiet, 255);
});

test('discontinuities invalidate the window and the next flush starts a fresh one', () => {
  const {play, results} = consumer();
  play({flushed:true, advance:256});
  for (let i = 0; i < 2000; i++) play();
  assert.equal(results.length, 0);
  play({epoch:6, flushed:true});
  for (let i = 0; i < 2000; i++) play({epoch:6});
  assert.equal(results.length, 1);
  assert.equal(results[0].epoch, 6);
  assert.equal(results[0].firstSignal, null);
});

test('reject mixed epochs, incomplete PCM windows and drift in pinned worklet hooks', () => {
  const valid = report();
  for (const alter of [a => a.epoch++, a => a.epochAck++, a => a.report.epoch++,
    a => a.mixer.epoch++, a => a.mixer.fills = null, a => a.mixer.slices++,
    a => a.report.frames--, a => a.report.consumed++, a => a.report.firstSignal = 0,
    a => a.report.firstSignal = null, a => a.report.gaps = 0, a => a.report.initialFill = null]) {
    const bad = structuredClone(valid);
    alter(bad);
    assert.throws(() => startupReport(2, bad, 'observe'));
  }
  assert.throws(() => startupReport(0, valid, 'observe'));
  for (const transform of [observeController, observeWorklet])
    assert.throws(() => transform(''), /Unexpected audio startup source/);
});
