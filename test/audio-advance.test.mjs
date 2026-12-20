// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {armDelivery, detachDelivery, summarizeDelivery} from './audio-delivery/trial.mjs';
import {options} from './endurance.mjs';

test('service trials share the worklet probe and require one early or passive restore', () => {
  const env = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'package'};
  assert.equal(options(env).deliveryProbe, false);
  for (const mode of ['control', 'worklet', 'guarded', 'observe', 'advance']) {
    const trial = {...env, ENDURANCE_AUDIO_DELIVERY:mode};
    for (const trace of ['early', 'passive']) {
      const config = options({...trial, ENDURANCE_AUDIO_TRACE:trace});
      assert.equal(config.audioDelivery, mode);
      assert.equal(config.deliveryProbe, mode !== 'control');
    }
    for (const trace of [undefined, 'producer', 'fields', '1'])
      assert.throws(() => options({...trial, ENDURANCE_AUDIO_TRACE:trace}), /Audio delivery/);
    assert.throws(() => options({...trial, ENDURANCE_AUDIO_TRACE:'passive', ENDURANCE_SEGMENT_SECONDS:'30'}),
      /Audio delivery/);
  }
});

function sample(mode = 'advance') {
  const advance = mode === 'advance';
  const frames = advance ? 256 : 0;
  const reads = () => ({fresh:Number(advance), replayed:Number(advance), stale:Number(advance)});
  const all = () => ({fresh:400, replayed:12, stale:3, skipped:3, published:412, dropped:0});
  return {mode, fields:300, slices:3, delayed:0, ready:0, eligible:2, checks:advance ? 2 : 0,
    packets:Number(advance), withoutPacket:0, pulls:Number(advance), frames, debited:frames, dma:reads(), stream:reads(), allDma:all(), allStream:all(),
    peak:{field:0, ms:9, slices:1, frames, dmaPublished:2, streamPublished:2, dmaReady:0, streamReady:0, pairedReady:0}};
}

// Run the serialized page callbacks with only the worklet module stubbed.
function fixture(service) {
  const calls = [];
  const core = {
    _DolphinGuestService:n => { calls.push(n); return 1; },
    _DolphinGuestServiceStats:() => { calls.push('stats'); return service ? JSON.stringify(service) : 0; },
    UTF8ToString:s => s
  };
  const window = {EJS_emulator:{Module:core}};
  async function capture(module, guarded) {
    assert.equal(module, core);
    calls.push(guarded ? 'guarded' : 'capture');
    return seconds => {
      calls.push(seconds);
      return () => ({gain:1});
    };
  }
  const page = {evaluate(fn, arg) {
    const body = fn.toString().replace("import('/delivery/capture.js')", 'worklet');
    return runInNewContext('(' + body + ')(arg)', {window, worklet:{capture}, performance, arg});
  }};
  return {page, calls, core};
}

test('arm after capture, defer the service read and preserve replayed and stale reads on both inputs', async () => {
  for (const [mode, id] of [['worklet'], ['guarded'], ['observe', 3], ['advance', 4]]) {
    const service = sample(mode);
    const {page, calls} = fixture(service);
    await armDelivery(page, mode);
    await detachDelivery(page, 15);
    const expected = id ? ['capture', id, 15] : [mode === 'guarded' ? 'guarded' : 'capture', 15];
    assert.deepEqual(calls, expected);
    const report = await summarizeDelivery(page, mode);
    assert.equal(report.gain, 1);
    assert.equal('service' in report, Boolean(id));
    if (id) {
      expected.push('stats');
      assert.deepEqual(structuredClone(report.service), service);
    }
    assert.deepEqual(calls, expected);
  }
});

test('missing and rejected service requests stop the trial before restore', async () => {
  for (const request of [undefined, () => 0, () => 2]) {
    const {page, core} = fixture();
    core._DolphinGuestService = request;
    await assert.rejects(armDelivery(page, 'advance'), /request rejected/);
  }
});

test('service reports require completed fields, bounded grants and full repayment', async () => {
  async function read(service, mode = 'advance') {
    const {page} = fixture(service);
    await armDelivery(page, mode);
    await detachDelivery(page, 5);
    return summarizeDelivery(page, mode);
  }
  await assert.rejects(read(null), /repay/);
  await assert.rejects(read(sample(), 'observe'), /evidence/);
  await assert.rejects(read({...sample(), mode:'observe'}, 'observe'), /evidence/);
  const empty = {...sample('observe'), mode:'advance', checks:2};
  await read(empty);
  await read({...sample(), packets:0, withoutPacket:1});
  await assert.rejects(read({...empty, checks:1}), /evidence/);
  for (const change of [s => s.fields--, s => s.eligible = 4, s => s.checks = 3, s => s.pulls = 3,
    s => s.debited--, s => s.frames = s.debited = 385, s => s.frames = s.debited = 0,
    s => s.peak.dmaPublished--, s => s.peak.streamPublished--, s => s.peak.slices = 0,
    s => s.dma.fresh = -1, s => s.stream.stale = 0.5, s => s.allDma.replayed = 0,
    s => s.packets = 0, s => s.withoutPacket++, s => s.frames = s.debited = 257,
    s => s.allStream.published = 400, s => s.dma.fresh = 256, s => delete s.allDma.dropped,
    s => s.allDma.fresh = s.allDma.replayed = s.allDma.stale = 0,
    s => delete s.allStream.stale, s => delete s.stream]) {
    const service = sample();
    change(service);
    await assert.rejects(read(service), /evidence/);
  }
});
