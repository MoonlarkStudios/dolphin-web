// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {getEventListeners} from 'node:events';
import {armStartup, observeStartup, startupReport} from './startup-audio.mjs';
import {options} from './endurance.mjs';

test('startup observation is opt-in and independent of restore tracing', () => {
  const env = {GAMECUBE_DISC:'test.iso', GAMECUBE_STATE:'test.sav', ENDURANCE_BUNDLE:'bundle'};
  assert.equal(options(env).startupAudio, false);
  assert.equal(options({...env, ENDURANCE_STARTUP_AUDIO:'1'}).startupAudio, true);
  assert.throws(() => options({...env, ENDURANCE_STARTUP_AUDIO:'yes'}), /STARTUP_AUDIO/);
});

test('fixed prefix clips at three seconds and includes both empty edges', () => {
  const sample = {from:1, to:5, frames:[1.02, 1.04, 4.2], submissions:[2, 2, 3, 4.5],
    intervals:[{at:0.9, queued:0.85, end:2, signal:true}, {at:3, queued:3, end:4.5}]};
  const {whole, firstThree} = startupReport(sample);
  assert.equal(whole.audio.uncoveredMs, 1500);
  assert.equal(firstThree.audio.uncoveredMs, 1000);
  assert.equal(whole.frames.count, 3);
  assert.deepEqual(firstThree.frames, {count:2, longestMs:2960, over50:1});
  assert.deepEqual(firstThree.submissions, {count:3, longestMs:1000, over50:3});
  const short = {from:4, to:4.5, frames:[], submissions:[], intervals:[]};
  assert.equal(startupReport(short).firstThree, null);
  assert.equal(startupReport(short).whole.submissions.longestMs, 500);
  assert.throws(() => startupReport({...short, frames:[4.6]}), /Invalid startup/);
  assert.throws(() => startupReport({...sample, submissions:[2,1]}), /Invalid startup/);
});

test('arm before launch and start on the Running caption in the same page turn', () => {
  const caption = {textContent:'Loading…'};
  let changed, stopped = false, observed = false;
  class MutationObserver {
    constructor(callback) { changed = callback; }
    observe(target, options) { assert.equal(target, caption); assert.ok(options.childList); }
    disconnect() { stopped = true; }
  }
  runInNewContext('(' + armStartup + ')(start)', {MutationObserver,
    document:{querySelector:() => caption}, start:() => { observed = true; }});
  changed();
  assert.equal(observed, false);
  caption.textContent = 'Running';
  changed();
  assert.ok(observed && stopped);
});

test('a boundary observation is excluded and exactly 50 ms is within budget', () => {
  const {whole} = startupReport({from:1, to:1.1, frames:[1.05, 1.1], submissions:[], intervals:[]});
  assert.deepEqual(whole.frames, {count:1, longestMs:50, over50:0});
});

function harness() {
  const clock = Object.assign(new EventTarget(), {state:'running', currentTime:1});
  const document = Object.assign(new EventTarget(), {hidden:false});
  let tick, stopped = false;
  function query() { assert.equal(this, AL); return 42; }
  const AL = {getSourceParam:query, currentCtx:{audioCtx:clock, sources:{1:{}}}};
  const window = {EJS_emulator:{Module:{AL}}, scheduledAudio:() => []};
  runInNewContext('(' + observeStartup + ')()', {window, document,
    requestAnimationFrame:fn => { tick = fn; return 1; },
    cancelAnimationFrame:id => { assert.equal(id, 1); stopped = true; }});
  return {clock, document, AL, tick, finish:window.finishStartup, check:() => {
    assert.equal(stopped, true);
    assert.equal(AL.getSourceParam, query);
    assert.equal(window.finishStartup, undefined);
    assert.equal(getEventListeners(clock, 'statechange').length, 0);
    assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
  }};
}

test('startup counts only the existing source state query and releases hooks on interruption', () => {
  const test = harness();
  test.clock.dispatchEvent(new Event('statechange'));
  test.clock.currentTime = 2;
  test.tick();
  test.AL.getSourceParam('alGetSourcef', 1, 0x1010);
  test.AL.getSourceParam('alGetSourcei', 2, 0x1010);
  assert.equal(test.AL.getSourceParam('alGetSourcei', 1, 0x1010), 42);
  test.clock.currentTime = 3;
  const observation = startupReport(test.finish());
  assert.equal(observation.whole.frames.count, 1);
  assert.equal(observation.whole.submissions.count, 1);
  test.check();
  const hidden = harness();
  hidden.document.dispatchEvent(new Event('visibilitychange'));
  assert.throws(hidden.finish, /interrupted/);
  hidden.check();
  const paused = harness();
  paused.clock.state = 'suspended';
  paused.clock.dispatchEvent(new Event('statechange'));
  paused.clock.state = 'running';
  assert.throws(paused.finish, /interrupted/);
  paused.check();
  const changed = harness();
  changed.clock.dispatchEvent(new Event('statechange'));
  changed.clock.dispatchEvent(new Event('statechange'));
  assert.throws(changed.finish, /interrupted/);
  changed.check();
});
