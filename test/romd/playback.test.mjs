// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {audioCoverage} from '../audio-schedule.mjs';
import {beginResumeAudio} from './playback.mjs';

function start() {
  const context = Object.assign(new EventTarget(),{currentTime:10,state:'running'});
  const stats = {epoch:2,appliedEpoch:2};
  const currentCtx = {audioCtx:context};
  const clock = {now:() => context.currentTime*1000};
  const window = {
    EJS_emulator:{Module:{AL:{currentCtx},presentation:{stats}}},
    enduranceCoverage:audioCoverage,
    scheduledAudio:() => [{at:9,end:12,queued:8},{at:12.5,end:16,queued:12}]
  };
  runInNewContext('('+beginResumeAudio.toString()+')()',{window,performance:clock});
  return {window,context,stats,currentCtx,clock};
}

test('Resume audio includes existing tails and clips to the first five seconds',() => {
  const {context,window} = start();
  context.currentTime = 14;
  assert.equal(window.finishResumeAudio(),false);
  context.currentTime = 18;
  const result = window.finishResumeAudio();
  assert.equal(result.seconds,5);
  assert.equal(result.uncoveredMs,500);
  assert.equal(window.finishResumeAudio,undefined);
});

test('Resume audio rejects clock drift, changed context, suspension and superseded restores',() => {
  for (const change of [s => {s.clock.now = () => 18000;},s => {s.currentCtx.audioCtx = {};},
    s => s.context.dispatchEvent(new Event('statechange')),s => {s.stats.epoch++;}]) {
    const s = start();
    s.context.currentTime = 16;
    change(s);
    assert.throws(() => s.window.finishResumeAudio(),/clock/);
  }
});
