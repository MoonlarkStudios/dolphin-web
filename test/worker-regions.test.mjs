// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {guestMetrics, guestVariant, loadGuestAssets} from './guest.mjs';
import {regionMode} from './guest-regions.mjs';
import {observeDiscWrite} from './observe-disc.mjs';
import {observeWorkerOutput} from './worker-regions.mjs';

const options = {guest:true, targets:['emulatorjs-worker'], control:'sync-idle'};
const resolve = (name, change) => guestVariant(name, {...options, ...change});

test('only the matched region pair admits a timed RetroArch worker trace', () => {
  for (const name of ['region-rfi', 'region-continue']) {
    const variant = resolve(name);
    const direct = resolve(name, {targets:['direct']});
    assert.deepEqual(variant, {...direct, build:'worker-regions', folder:name + '/'});
    const trace = {variant, control:'sync-idle', traceGuest:true, pictures:true};
    assert.equal(regionMode('on', trace), 'on');
    for (const mode of [undefined, 'off', 'diagnostic'])
      assert.throws(() => regionMode(mode, trace), /BENCH_REGIONS/);
    for (const change of [{traceGuest:false}, {control:undefined}, {pictures:false}, {sampleCpu:true}, {recovery:true}])
      assert.throws(() => regionMode('on', {...trace, ...change}), /BENCH_REGIONS/);
    for (const change of [{guest:false}, {targets:['direct','emulatorjs-worker']}, {targets:['emulatorjs-webgpu']},
      {control:'direct-block'}, {control:undefined}, {control:'unlimited'}])
      assert.throws(() => resolve(name, change), /BENCH_VARIANT/);
  }
  for (const name of ['region-unmatched', 'region-msr', 'regions', 'region-audio'])
    assert.throws(() => resolve(name), /BENCH_VARIANT/);
});

test('selecting a worker requires both distinct profile archives in the current manifest', () => {
  const archive = 'dolphin-thread-wasm.data';
  const a = 'region-rfi/' + archive, b = 'region-continue/' + archive;
  const hash = value => createHash('sha256').update(value).digest('hex');
  const manifest = {[a]:hash(a), [b]:hash(b)};
  const load = (changes = {}) => loadGuestAssets(
    file => file === 'digests.json' ? JSON.stringify({...manifest, ...changes}) : Buffer.from(file),
    {linked:true, variant:resolve('region-rfi')});
  const {assets} = load();
  assert.equal(assets.size, 1);
  assert.equal(assets.get('/data/cores/' + archive).body.toString(), a);
  for (const invalid of [{[a]:undefined}, {[b]:undefined}, {[b]:hash(a)}])
    assert.throws(() => load(invalid), /build:guest-hosts/);
  assert.throws(() => load({[a]:hash('stale')}), /build mismatch/);
});

test('RetroArch trial attributes scanout and scheduler time without fabricating direct admission turns', () => {
  const list = (length, f) => Array.from({length}, (_,i) => f(i));
  const emitted = {modules:0, ops:0, bytes:0, body:0, gprs:0};
  const samples = list(7, n => ({
    wall:n*4000, ticks:n*1945944000, sleep:0, blocks:n*240, newPresents:1+n*240,
    compiles:0, compile:0, gpuWait:0, gpuWaits:0, discWait:0, emitted
  }));
  const timeline = list(1441, i => [i*4000/240, 0, 0]).flat();
  const pictures = {
    boundaries:list(1441, i => [i+1, i+1, i, 0, i]).flat(),
    swaps:list(1441, i => [2*(i+1), i+1, 0, 0, 1]).flat(),
    targets:list(1441, () => 1), swapCopies:list(1441, i => i)
  };
  const end = {enabled:true, chainEnabled:true, queued:1, installed:1, bytes:8, live:1, mapped:1,
    refused:0, hleRefused:0, dropped:0, installMs:1};
  const start = Object.fromEntries(Object.entries(end).map(([key, value]) =>
    ['start' + key[0].toUpperCase() + key.slice(1), value]));
  const syncStats = {budgetUs:0, waits:0, reached:0, timeouts:0, interrupted:0, pauses:0, requestedUs:0,
    elapsedUs:0, overshootUs:0, maxFieldUs:0, clockErrors:0, waitedFields:0, spentFields:0};
  const raw = {samples, fields:1440, warmup:300, polls:1740, hash:123, timeline, headroom:1, mask:0x8270000,
    fused:1, control:0, dispatch:30, speed:0, syncOnIdle:true, recovery:false, pictures, syncStats,
    regions:{...start, ...end, diagnostic:false}};
  const marks = list(1441, i => ({name:'dolphin.field.' + i, pid:1, tid:2, ts:Math.round(i*4e6/240), tts:i*1000}));
  const config = {marks, linked:true, variant:resolve('region-continue'), pacing:'sync-idle',
    pictures:true, regions:'on', scheduler:() => ({polls:41})};
  const replay = (data, settings) => guestMetrics({...raw, ...data}, 0, {...config, ...settings});
  const {guest:{thread}} = replay();
  assert.equal(thread.pictures.fresh.fields, 1440);
  assert.equal(thread.scheduler.polls, 41);
  assert.equal(thread.admission, undefined);
  assert.equal(thread.repeatContext, undefined);
  for (const change of [{dispatch:28}, {syncOnIdle:false}, {recovery:true}, {pictures:undefined},
    {syncStats:undefined}, {pictures:{...pictures, swapCopies:[]}}])
    assert.throws(() => replay(change), /dispatch|synchronization|configuration|picture|budget|scanout/);
  for (const change of [{linked:false}, {expectedRecovery:false}, {regions:'diagnostic'}])
    assert.throws(() => replay({}, change), /configuration/);
});

test('the worker requests idle synchronization before the disc write only when opted in', () => {
  for (const enabled of [true,false]) {
    const Module = {};
    const emulator = {Module, on(name, fn) { assert.equal(name, 'saveDatabaseLoaded'); fn({}); }};
    const window = {EJS_emulator:emulator};
    runInNewContext('(' + observeDiscWrite + ')(enabled)', {window, enabled});
    window.EJS_ready();
    assert.equal(Module.dolphinSyncOnSkipIdle, enabled || undefined);
  }
});

test('worker output keeps delayed presentations and detaches the observer on a failed flush', async () => {
  for (const failure of [true, false]) {
    let callback;
    const presentation = {
      observe(fn) { callback = fn; return () => { callback = undefined; }; },
      async flush() {
        if (failure) throw Error('barrier');
        callback('new', 105);
      }
    };
    const window = {EJS_emulator:{Module:{presentation}}, beginAudioAudit:() => () => ({submitted:1}),
      scene:{startProfile:() => ({stop:() => ({animationCallbacks:1})})}};
    let ms = 0;
    runInNewContext('(' + observeWorkerOutput + ')()', {window, performance:{timeOrigin:100, now:() => ms}});
    const probe = window.scene.startProfile();
    ms = 10;
    if (failure) await assert.rejects(probe.stop(), /barrier/);
    else {
      const result = await probe.stop();
      assert.equal(result.animationCallbacks, 1);
      assert.equal(result.audio.submitted, 1);
      assert.equal(result.presentation.from, 100);
      assert.equal(result.presentation.to, 110);
      assert.equal(result.presentation.frames[0].kind, 'new');
    }
    assert.equal(callback, undefined);
  }
});
