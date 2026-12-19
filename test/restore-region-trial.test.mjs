// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {armRegionTrial} from './restore-region-trial.mjs';

function trial(enabled) {
  const calls = [];
  const state = {transfers:7, ticks:1234, start:123, engaged:-1, ready:true};
  const core = {
    _DolphinWeb_SyncField() { calls.push('fence'); return state.ready; },
    _GetCoreTicksHigh:() => 0,
    _GetCoreTicksLow:() => state.ticks,
    _DolphinWeb_RegionTransfers() { calls.push('read'); return state.transfers; },
    _SetPpcWasmJitWarmup(policy, delay) { calls.push([policy, delay]); },
    _DolphinWeb_JitSetRegionsEnabled(value) { calls.push(value); },
    _GetPpcWasmJitArmStartFrame:() => state.start,
    _GetPpcWasmJitEngagedFrame:() => state.engaged
  };
  const window = {EJS_emulator:{Module:core}, async restoreWithAudioPrefix(restore) {
    delete window.restoreWithAudioPrefix;
    calls.push('begin');
    const result = await restore();
    calls.push('end');
    return result;
  }};
  const arm = () => runInNewContext('(' + armRegionTrial + ')(enabled)', {window, enabled,
    setTimeout(fn, ms) {
      calls.push(ms);
      ++state.ticks;
      if (enabled) state.transfers += 2000;
      Object.assign(state, state.update);
      fn();
    }});
  arm();
  return {calls, state, window, arm};
}

test('region trials check dispatch after the prefix and use the existing playback fence', async () => {
  for (const enabled of [true, false]) {
    const {calls, state, window, arm} = trial(enabled);
    assert.throws(arm, /Invalid/);
    assert.equal(await window.restoreWithAudioPrefix(() => {
      state.transfers += 17; // prior-slice carry cannot confirm either arm
      calls.push('load');
      return 1234;
    }), 1234);
    await window.confirmRegionTrial();
    assert.equal(window.confirmRegionTrial, undefined);
    state.engaged = state.start + 600;
    assert.deepEqual(structuredClone(window.finishRegionTrial()),
      {enabled, checkTransfers:enabled ? 2000 : 0, guardedAfterFields:600});
    assert.equal(window.finishRegionTrial, undefined);
    assert.deepEqual(calls, ['fence', [1, 600], Number(enabled), 'begin', 'load', 'end',
      'fence', 'read', 100, 'fence', 'read', 1]);
  }
});

test('reject missing progress, stale or contradictory counters and early guarded blocks', async () => {
  for (const [enabled, update] of [[true, {transfers:7}], [false, {transfers:8}],
    [false, {transfers:6}], [true, {transfers:NaN}], [false, {ticks:1234}],
    [true, {engaged:42}], [false, {ready:false}]]) {
    const {window, state, calls} = trial(enabled);
    await window.restoreWithAudioPrefix(() => {});
    state.update = update;
    await assert.rejects(window.confirmRegionTrial(), /region|Guarded/);
    assert.equal(window.finishRegionTrial, undefined);
    assert.equal(calls.at(-1), 1);
  }
});

test('region trials require the requested activation field during gameplay', async () => {
  for (const update of [{engaged:722}, {engaged:-1}, {start:-1, engaged:599}]) {
    const {window, state} = trial(false);
    await window.restoreWithAudioPrefix(() => {});
    await window.confirmRegionTrial();
    Object.assign(state, update);
    assert.throws(() => window.finishRegionTrial(), /activation/);
  }
});

test('a failed restore re-enables dispatch without retrying the guest', async () => {
  const busy = trial(false);
  busy.state.ready = false;
  await assert.rejects(busy.window.restoreWithAudioPrefix(() => {}), /pause/);
  assert.deepEqual(busy.calls, ['fence']);
  const {calls, window} = trial(false);
  await assert.rejects(window.restoreWithAudioPrefix(() => { throw Error('load failed'); }), /load failed/);
  assert.deepEqual(calls, ['fence', [1, 600], 0, 'begin', 1]);
});
