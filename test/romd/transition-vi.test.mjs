// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {installTransitionVi} from './transition-vi.mjs';

const origin = 1_700_000_000_000;
const ticks = 2 ** 35;

function fixture() {
  const window = new EventTarget(), document = new EventTarget();
  const state = {ptr:128,capacity:8192,head:0xfffffffe,generation:3,enabled:0,capture:0,
    ms:60_000,switches:[]};
  const buffer = new SharedArrayBuffer(state.ptr + state.capacity * 32);
  const view = new DataView(buffer,state.ptr);
  const core = {
    HEAPU8:new Uint8Array(buffer),
    _DolphinWeb_HarnessViRing:() => state.ptr,
    _DolphinWeb_HarnessViRingCapacity:() => state.capacity,
    _DolphinWeb_HarnessViRingHead:() => state.head | 0,
    _DolphinWeb_HarnessLoadGeneration:() => state.generation,
    _DolphinWeb_HarnessCaptureState:() => state.capture,
    _DolphinWeb_HarnessEnabled:() => state.enabled,
    _DolphinWeb_HarnessEnable(value) {
      state.switches.push(value);
      state.enabled = value;
      if (value && state.fail) throw Error('Enable failed');
    }
  };
  window.EJS_emulator = {Module:core};
  runInNewContext('(' + installTransitionVi + ')()',{
    window,document,SharedArrayBuffer,performance:{timeOrigin:origin,now:() => state.ms},
    setTimeout(fn,ms) { state.timeout = ms; state.timer = fn; return 1; },
    clearTimeout() { state.timer = undefined; }
  });
  function publish(i,{at = origin + 60_010 + i * 16,tick = ticks + i,vi = 3610 + i,
    sequence = 2 * state.head + 2} = {}) {
    const offset = (state.head % 8192) * 32;
    view.setUint32(offset + 4,5000 + i,true);
    view.setFloat64(offset + 8,at,true);
    view.setBigUint64(offset + 16,BigInt(tick),true);
    view.setUint32(offset + 24,vi,true);
    view.setUint32(offset,sequence,true);
    state.head = (state.head + 1) >>> 0;
    state.ms = 90_000;
  }
  return {window,document,state,core,begin:options => window.beginTransitionVi(core,options),publish};
}

test('the 45-second Resume sample has a separate timeout beyond the passive window',() => {
  const {state,begin,publish} = fixture();
  const sample = begin({resume:true});
  assert.equal(state.timeout,60_000);
  publish(0);
  publish(1,{at:origin+105_005});
  state.ms = 105_100;
  assert.equal(sample.finish().fields.length,2);
  assert.equal(state.enabled,0);
});

test('transition VI reads the existing generation across ring and u32 head wrap',() => {
  const {state,begin,publish} = fixture();
  const sample = begin();
  assert.throws(begin,/busy/);
  for (let i = 0; i < 3; ++i) publish(i);
  assert.deepEqual(structuredClone(sample.finish()),{
    from:origin + 60_000,to:origin + 90_000,fields:[
      {at:origin + 60_010,ticks,vi:3610},
      {at:origin + 60_026,ticks:ticks+1,vi:3611},
      {at:origin + 60_042,ticks:ticks+2,vi:3612}
    ]
  });
  sample.stop();
  assert.throws(sample.finish,/stopped/);
  assert.deepEqual(state.switches,[1,0]);
  assert.equal(state.timer,undefined);
});

test('transition VI rejects busy or incompatible rings before enabling',() => {
  for (const change of [{enabled:1},{capture:1},{ptr:0},{ptr:4},{ptr:136},{capacity:4096}]) {
    const {state,begin} = fixture();
    Object.assign(state,change);
    assert.throws(begin,/Invalid or busy/);
    assert.deepEqual(state.switches,[]);
  }
  const {core,begin} = fixture();
  core.HEAPU8 = new Uint8Array(core.HEAPU8.length);
  assert.throws(begin,/Invalid or busy/);
});

test('transition VI restores idle on partial activation, timeout, navigation and hiding',() => {
  const failed = fixture();
  failed.state.fail = true;
  assert.throws(failed.begin,/Enable failed/);
  assert.deepEqual(failed.state.switches,[1,0]);
  for (const event of ['timeout','pagehide','visibilitychange']) {
    const {state,window,document,begin} = fixture();
    const sample = begin();
    assert.equal(state.timeout,45_000);
    if (event === 'timeout') state.timer();
    else (event === 'pagehide' ? window : document).dispatchEvent(new Event(event));
    assert.equal(state.enabled,0);
    assert.equal(state.timer,undefined);
    sample.stop();
    assert.throws(sample.finish,/stopped/);
    assert.deepEqual(state.switches,[1,0]);
  }
});

test('transition VI rejects partial, stale, discontinuous or imprecise entries',() => {
  for (const bad of [{sequence:1},{sequence:2},{vi:3612},{vi:0},{at:NaN},
    {at:origin+59_999},{at:origin+90_001},{at:origin+60_009},{tick:ticks-1},{tick:2**53}]) {
    const {begin,publish,state} = fixture();
    const sample = begin();
    publish(0);
    publish(1,bad);
    assert.throws(sample.finish,/transition VI entry/);
    assert.equal(state.enabled,0);
  }
});

test('transition VI refuses changes in owner, generation, duration or ring extent',() => {
  for (const change of [{generation:4},{ptr:64},{capture:1},{enabled:0},{ms:106_000},
    {head:0xfffffffe},{head:8191},{replaced:true}]) {
    const {begin,publish,state,window} = fixture();
    const sample = begin();
    publish(0);
    publish(1);
    Object.assign(state,change);
    if (change.replaced) window.EJS_emulator.Module = {};
    assert.throws(sample.finish,/VI/);
    assert.deepEqual(state.switches,[1,0]);
  }
});
