// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {options} from './endurance.mjs';
import {checkWorkerBoot, requestWorkerBoot, workerBootOptions} from './worker-boot.mjs';

const config = {GAMECUBE_DISC:'local.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'package'};

test('untouched, explicit default, sleeping and bounded FIFO trials stay distinct', () => {
  assert.deepEqual(workerBootOptions({}), {});
  assert.equal(options(config).gpuSpinUs, undefined);
  assert.equal(options(config).syncOnIdle, undefined);
  for (const [name, us] of [['gpu-default', -1], ['gpu-sleep', 0], ['gpu-spin', 200]])
    assert.equal(options({...config, ENDURANCE_GPU_IDLE:name}).gpuSpinUs, us);
  assert.equal(options({...config, ENDURANCE_SYNC_ON_IDLE:'0'}).syncOnIdle, false);
  assert.equal(options({...config, ENDURANCE_SYNC_ON_IDLE:'1'}).syncOnIdle, true);
  for (const bad of ['', '0', 'sleep', 'gpu-spin '])
    assert.throws(() => options({...config, ENDURANCE_GPU_IDLE:bad}), /idle policy/);
  assert.throws(() => options({...config, ENDURANCE_SYNC_ON_IDLE:'yes'}), /ENDURANCE_SYNC_ON_IDLE/);
  for (const setting of [{ENDURANCE_GPU_IDLE:'gpu-sleep'}, {ENDURANCE_SYNC_ON_IDLE:'1'}])
    assert.throws(() => options({...config, ...setting, ENDURANCE_CPU_THREAD:'0'}), /separate/);
});

function trial(settings) {
  const window = {};
  const arm = () => runInNewContext('(' + requestWorkerBoot + ')(settings)', {window, settings});
  const check = requested => runInNewContext('(' + checkWorkerBoot + ')(requested)', {window, requested});
  arm();
  return {window, arm, check};
}

test('translation pacing is a per-launch opt-in applied before starting the player', async () => {
  for (const value of [undefined, '0', '1']) {
    const settings = options({...config, ENDURANCE_TRANSLATION_PACING:value});
    const {window} = trial(settings);
    const Module = {};
    window.EJS_dolphinWebGPU = {worker:true, direct:true, start(args) {
      assert.equal(args.Module.dolphinPaceTranslation, value === '1' ? true : undefined);
    }};
    await window.EJS_dolphinWebGPU.start({Module});
    assert.equal(window.workerBootApplied, true);
  }
  assert.throws(() => options({...config, ENDURANCE_TRANSLATION_PACING:'yes'}), /TRANSLATION_PACING/);
});

test('GPU settings reach the correct module before its first start without requiring a profile', async () => {
  for (const us of [0, 200, -1]) {
    const {window, arm, check} = trial({gpuSpinUs:us, syncOnIdle:false});
    const calls = [];
    const args = {Module:{
      _DolphinWeb_SetGpuSpinBudget:value => calls.push(value),
      presentation:{stats:{active:true}}, _DolphinWeb_PacingConfig:() => 8
    }};
    const player = {direct:true, worker:true, start(input) {
      assert.equal(this, player);
      assert.equal(input, args);
      calls.push(input.Module.dolphinSyncOnSkipIdle);
      return 'ready';
    }};
    assert.throws(arm, /fresh worker/);
    window.EJS_dolphinWebGPU = player;
    assert.equal(window.EJS_dolphinWebGPU.worker, true);
    assert.throws(() => check(true), /Missing worker/);
    assert.equal(await window.EJS_dolphinWebGPU.start(args), 'ready');
    window.EJS_emulator = {started:true, ...args};
    assert.equal(check(true), false);
    assert.deepEqual(calls, [us, false]);
  }
});

test('read back the effective native sync bit and reject retired or incorrect workers', async () => {
  const {window, check} = trial({syncOnIdle:true});
  assert.throws(() => { window.EJS_dolphinWebGPU = {worker:false, direct:true}; }, /WebGPU worker/);
  window.EJS_dolphinWebGPU = {worker:true, direct:true, start() {}};
  let calls = 0;
  const Module = {presentation:{stats:{active:true}}, _DolphinWeb_PacingConfig() { ++calls; return 9; }};
  await window.EJS_dolphinWebGPU.start({Module});
  assert.equal(Module.dolphinSyncOnSkipIdle, true);
  window.EJS_emulator = {started:true, Module};
  assert.equal(check(true), true);
  Module.presentation.stats.active = false;
  assert.throws(() => check(false), /Inactive worker/);
  assert.equal(calls, 1);
});

test('a missing setter never starts or marks a trial as applied', async () => {
  const {window} = trial({gpuSpinUs:0});
  let starts = 0;
  window.EJS_dolphinWebGPU = {worker:true, direct:true, start() { ++starts; }};
  await assert.rejects(window.EJS_dolphinWebGPU.start({Module:{}}), /SetGpuSpinBudget/);
  assert.equal(starts, 0);
  assert.equal(window.workerBootApplied, undefined);
});
