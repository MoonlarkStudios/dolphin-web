// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {armCopies} from './qualification/romd/copies.mjs';

const origin = 1700000000000;
const pin = 'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6';

function fixture(on = 1) {
  const buffer = new SharedArrayBuffer(256);
  const head = new Uint32Array(buffer,64,4);
  head.set([1,96,on,0]);
  const fields = new Float64Array(buffer,80,10);
  const producer = new Uint32Array(buffer,176,16);
  producer[0] = 2;
  const meta = {content:'release:4.2.3-5:'+pin+':1'};
  const state = {ptr:64,enables:0,clears:0,at:0,scratch:16,harness:1};
  const dvd = new Uint32Array(10), efb = new Uint32Array(33), io = [];
  let tick;
  const core = {
    HEAPU8:new Uint8Array(buffer),
    presentation:{stats:{epoch:1,appliedEpoch:1,active:true,direct:true}},
    _malloc(n) { assert.equal(n,40); io.push('malloc'); return state.scratch; },
    _free(ptr) { assert.equal(ptr,state.scratch); io.push('free'); },
    _DolphinWeb_HarnessEnabled:() => state.harness,
    _DolphinWeb_HarnessEfbSyncWords:() => efb.length,
    _DolphinWeb_HarnessEfbSyncWord:i => efb[i] | 0,
    _DolphinWeb_SetDiscReadStatsEnabled(on) { io.push(on); },
    _DolphinWeb_DiscReadStats(ptr) {
      assert.equal(ptr,state.scratch);
      assert.equal(io.at(-1),1);
      new Uint32Array(buffer,ptr,10).set(dvd);
    },
    _DolphinWeb_HarnessLoadGeneration:() => 2,
    _GetLastLoadedCheckpointGeneration:() => 2,
    _DolphinWeb_HarnessLoadStats:() => 176,
    _DolphinWeb_HarnessLoadStatsWords:() => 16,
    _DolphinWeb_HarnessLoadStatsEnable(on) { state.recording = on; },
    _DolphinWeb_HeadroomStats(request) {
      if (request === 0) ++state.enables;
      else assert.equal(request,-1);
      return state.ptr;
    }
  };
  const w = {
    EJS_emulator:{started:true,Module:core},dolphinRings:{},
    document:{querySelector:() => meta},location:{origin:'https://example.invalid'},
    EJS_pathtodata:'/dolphin/4.2.3-5/data/',crossOriginIsolated:true,
    performance:{timeOrigin:origin,now:() => state.at++},
    setInterval(fn,ms) { assert.equal(ms,25); tick = fn; return 0; },
    clearInterval(id) { assert.equal(id,0); ++state.clears; tick = undefined; }
  };
  function arm(view = Float64Array) {
    // Like frame.evaluate, no access to imports or module bindings.
    Function('window','Float64Array','('+armCopies.toString()+')()')(w,view);
    return w.dolphinCopies;
  }
  return {head,fields,producer,meta,state,core,w,arm,io,dvd,efb,tick:() => tick()};
}

test('request asynchronous activation once and preserve stalls in epoch-time brackets',() => {
  const f = fixture(0), monitor = f.arm();
  f.tick();
  f.head[2] = 1;
  f.fields[3] = 9;
  f.tick();
  f.state.at = 700;
  f.tick();
  f.fields[3] = 11;
  f.producer[5] = 17;
  f.fields[7] = 80;
  const samples = monitor.read();
  assert.equal(samples[2].work.shaders,17);
  assert.equal(samples[2].work.consumerWaitUs,80);
  assert.equal(f.state.recording,0);
  assert.deepEqual(samples.map(({from,to,copies}) => ({from,to,copies})),[
    {from:origin,to:origin+1,copies:9},
    {from:origin+700,to:origin+701,copies:9},
    {from:origin+702,to:origin+703,copies:11}
  ]);
  assert.equal(f.state.enables,1);
  monitor.stop();
  assert.equal(f.state.clears,1);
  assert.deepEqual(f.io,['malloc',1,0,'free']);
  assert.throws(monitor.read);
});

test('never reset an active counter or restart a stopped observation',() => {
  const f = fixture(), monitor = f.arm();
  assert.throws(f.arm);
  monitor.stop();
  monitor.stop();
  assert.equal(f.state.clears,1);
  assert.equal(f.state.enables,0);
  assert.deepEqual(f.io,['malloc',1,0,'free']);
  assert.throws(monitor.read);
  const pending = fixture(0);
  assert.throws(pending.arm().read);
  assert.equal(pending.state.clears,1);
  assert.deepEqual(pending.io,['malloc',1,0,'free']);
});

test('reject an unverified player or an incompatible shared layout before enabling',() => {
  for (const change of [
    f => f.meta.content = 'release:other', f => f.w.EJS_pathtodata = '/other',
    f => f.w.crossOriginIsolated = false, f => f.state.ptr = 65, f => f.state.ptr = 168,
    f => f.head[0] = 2, f => f.head[1] = 88, f => f.head[2] = 2,
    f => f.core.HEAPU8 = new Uint8Array(256),
    f => f.efb[0] = 2, f => f.efb[32] = 1, f => f.w.restoreIo = {},
    f => f.state.harness = 0, f => f.core._DolphinWeb_HarnessEfbSyncWords = () => 32,
    f => delete f.core._DolphinWeb_DiscReadStats,
  ]) {
    const f = fixture(0);
    change(f);
    assert.throws(f.arm);
    assert.equal(f.state.enables,0);
    assert.deepEqual(f.io,[]);
  }
});

test('retire the timer and reject the entire trace on discontinuity or invalid data',() => {
  for (const change of [
    f => f.head[2] = 0, f => f.fields[3] = 9, f => f.fields[3] = 10.5,
    f => f.fields[0] = 0, f => f.fields[9] = Infinity, f => f.fields[1] = NaN,
    f => f.state.at = 0, f => f.state.ptr = 72, f => f.core.presentation.stats.epoch++,
    f => f.core._GetLastLoadedCheckpointGeneration = () => 3,
    f => f.core.HEAPU8 = new Uint8Array(new SharedArrayBuffer(256)),
    f => f.state.harness = 0, f => f.efb[0] = 3, f => f.dvd[4] = 2**21,
  ]) {
    const f = fixture();
    f.fields.fill(10);
    const monitor = f.arm();
    change(f);
    f.tick();
    assert.equal(f.state.clears,1);
    assert.deepEqual(f.io,['malloc',1,0,'free']);
    assert.throws(monitor.read);
  }
});

test('reject a field that falls between the two whole-field reads',() => {
  const f = fixture();
  f.fields[3] = 1;
  class Torn extends Float64Array {
    slice() {
      const first = super.slice();
      this[3] = 0;
      return first;
    }
  }
  assert.throws(() => f.arm(Torn),/reset/);
  assert.equal(f.w.dolphinCopies,undefined);
});

test('refuse an overlapping or incompatible producer and retire its counters',() => {
  for (const change of [f => f.producer[0]++, f => f.core._DolphinWeb_HarnessLoadStats = () => 128]) {
    const f = fixture();
    change(f);
    assert.throws(f.arm);
    assert.equal(f.state.recording,0);
  }
});

test('read cumulative DVD totals and both EFB waits without resetting any fields',() => {
  const f = fixture();
  f.dvd.set([29,10,20,5,2,9,13,8,1,99]);
  const monitor = f.arm();
  f.dvd[0]++;
  f.dvd[3] += 128;
  f.efb[0] = 1;
  f.efb[5] = 0x80000001;
  f.efb[21] = 65;
  f.tick();
  f.efb[21] += 20;
  f.dvd[6]++;
  f.dvd[7] += 50;
  const rows = monitor.read();
  assert.deepEqual(rows.map(({work:v}) =>
    [v.discReads,v.discReadUs,v.discWaits,v.discWaitUs,v.efbWaitUs]),[
    [29,2**33+5,13,2**32+8,0],
    [30,2**33+133,13,2**32+8,0x80000001+65],
    [30,2**33+133,14,2**32+58,0x80000001+85]
  ]);
  assert.deepEqual(f.io,['malloc',1,0,'free']);
});

test('refuse invalid scratch or unsafe DVD duration and retire owned resources',() => {
  for (const address of [0,17,64,176,224]) {
    const f = fixture();
    f.state.scratch = address;
    assert.throws(f.arm,/scratch/);
    assert.equal(f.state.recording,0);
    assert.deepEqual(f.io,address ? ['malloc','free'] : ['malloc']);
  }
  const f = fixture();
  f.dvd[8] = 2**21;
  assert.throws(f.arm,/I\/O counters/);
  assert.equal(f.state.recording,0);
  assert.deepEqual(f.io,['malloc',1,0,'free']);
});

test('reject a reset of either EFB stream even if its sum or the DVD totals grow',() => {
  for (const change of [
    f => f.efb.fill(0), f => { --f.efb[5]; ++f.efb[21]; },
    f => { ++f.efb[5]; --f.efb[21]; }, f => --f.dvd[0], f => --f.dvd[3],
    f => --f.dvd[6], f => --f.dvd[7],
  ]) {
    const f = fixture();
    f.efb[0] = 1;
    f.efb[5] = f.efb[21] = 5;
    f.dvd.fill(10);
    const monitor = f.arm();
    change(f);
    assert.throws(monitor.read);
    assert.deepEqual(f.io,['malloc',1,0,'free']);
  }
});
