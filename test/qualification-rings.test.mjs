// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {armRings} from './qualification/romd/rings.mjs';

const count = 8192, vi = 64, swap = vi+32*count;
const pin = 'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6';
const origin = 1700000000000;

function fixture() {
  const buffer = new SharedArrayBuffer(swap+32*count);
  const words = new Uint32Array(buffer);
  const stats = {active:true,direct:true,epoch:3,appliedEpoch:3};
  const gates = {common:0,swaps:0};
  const heads = {vi:count-1,swap:count-1};
  const h = {
    LoadGeneration:() => 2, CaptureState:() => 0,
    Enable:on => gates.common = on, Enabled:() => gates.common,
    SwapsEnable:on => gates.swaps = on, SwapsEnabled:() => gates.common && gates.swaps,
    ViRing:() => vi, ViRingCapacity:() => count, ViRingHead:() => heads.vi,
    SwapRing:() => gates.swaps ? swap : 0, SwapRingCapacity:() => count, SwapRingHead:() => heads.swap
  };
  const core = {HEAPU8:new Uint8Array(buffer),presentation:{stats},_GetLastLoadedCheckpointGeneration:() => 2};
  const meta = {content:'release:4.2.3-5:'+pin+':1'};
  let t = 10;
  const w = {
    document:{querySelector:() => meta},location:{origin:'https://example.invalid'},
    EJS_pathtodata:'/dolphin/4.2.3-5/data/',crossOriginIsolated:true,EJS_emulator:{started:true,Module:core},
    performance:{timeOrigin:origin,now:() => t}
  };
  function arm(atomics = Atomics) {
    for (const [name,f] of Object.entries(h)) core['_DolphinWeb_Harness'+name] = f;
    // A serialized frame function has no access to module bindings.
    Function('window','Atomics','('+armRings.toString()+')()')(w,atomics);
    return w.dolphinRings;
  }
  function publish(kind,id,at,flags = 0,behind = 0,bytes = 0) {
    const n = heads[kind]++;
    const i = (kind === 'vi' ? vi : swap)/4+(n%count)*8;
    words[i+1] = id;
    new Float64Array(buffer)[i/2+1] = origin+at;
    words[i+4] = behind;
    words[i+5] = bytes;
    words[i+6] = flags;
    words[i+7] = 123456;
    Atomics.store(words,i,2*(n+1));
    t = 100;
    return i;
  }
  function off() { assert.deepEqual(gates,{common:0,swaps:0}); }
  return {heads,core,h,w,words,stats,gates,meta,arm,publish,off};
}

test('wrapped seqlocks expose only epoch times, VI identities, swap flags and nullable lag',() => {
  const f = fixture(), rings = f.arm();
  assert.deepEqual(f.gates,{common:1,swaps:1});
  f.publish('swap',16,11,0,0xffffffff,0xffffffff);
  f.publish('vi',17,12.5);
  f.publish('swap',17,13,1);
  f.publish('vi',18,14);
  f.publish('swap',18,15,2,1,16);
  f.publish('vi',19,16);
  assert.deepEqual(rings.read(),{
    vi:[{id:17,at:origin+12.5},{id:18,at:origin+14},{id:19,at:origin+16}],
    swaps:[
      {id:16,at:origin+11,fresh:false,held:false,behind:null,bytes:null},
      {id:17,at:origin+13,fresh:true,held:false,behind:0,bytes:0},
      {id:18,at:origin+15,fresh:false,held:true,behind:1,bytes:16}
    ]
  });
  f.off();
  rings.stop();
  assert.throws(rings.read,/stopped/);
});

test('only a restored approved diagnostic player with idle capture can arm',() => {
  for (const change of [
    f => f.meta.content = f.meta.content.replace(pin,'b'.repeat(64)),
    f => f.meta.content = f.meta.content.slice(0,-1)+'0',
    f => f.w.EJS_pathtodata = '/dolphin/lab/test/data/',
    f => f.w.crossOriginIsolated = false,
    f => delete f.h.SwapsEnabled,
    f => f.h.CaptureState = () => 1,
    f => f.h.LoadGeneration = () => 0,
    f => f.h.ViRingCapacity = () => count/2,
    f => f.stats.appliedEpoch--,
    f => f.core.HEAPU8 = new Uint8Array(swap+32*count),
    f => f.h.ViRing = () => vi+1,
    f => f.h.SwapRing = () => vi+8,
    f => f.h.SwapRing = () => swap+8,
    f => f.h.SwapsEnable = () => {}
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => f.arm(),/Picture rings/);
    f.off();
  }
  const f = fixture();
  f.gates.common = 1;
  assert.throws(() => f.arm(),/busy/);
  assert.equal(f.gates.common,1);
});

test('failed activation, explicit cancellation and a throwing swap stop release the common gate',() => {
  const a = fixture();
  a.h.Enable = on => { a.gates.common = on; if (on) throw Error('startup'); };
  assert.throws(() => a.arm(),/startup/);
  a.off();
  const b = fixture(), rings = b.arm();
  assert.throws(() => b.arm(),/release/);
  rings.stop();
  rings.stop();
  b.off();
  const c = fixture();
  c.h.SwapsEnable = on => { c.gates.swaps = on; if (!on) throw Error('shutdown'); };
  const broken = c.arm();
  assert.throws(broken.stop,/shutdown/);
  c.off();
});

test('read rejects resets, missing or invalid records, overwritten slots and ownership changes',() => {
  for (const change of [
    f => f.w.EJS_emulator.Module = {},
    f => f.stats.epoch++,
    f => f.core._GetLastLoadedCheckpointGeneration = () => 3,
    f => f.core.HEAPU8 = new Uint8Array(new SharedArrayBuffer(swap+32*count)),
    f => f.gates.swaps = 0,
    f => f.heads.swap = 0,
    f => f.heads.swap--,
    f => f.heads.vi += count,
    (f,i) => f.words[i]--,
    (f,i) => f.words[i] += 2,
    f => f.publish('swap',8,25,3),
    f => f.publish('vi',7,24),
    f => f.publish('vi',8,19),
    f => f.publish('vi',8,NaN),
    f => f.publish('vi',8,999)
  ]) {
    const f = fixture(), rings = f.arm();
    const i = f.publish('vi',7,20);
    f.publish('swap',7,21);
    change(f,i);
    assert.throws(rings.read,/Picture rings/);
    f.off();
  }
});

test('an entry overwritten after the first sequence load invalidates the whole window',() => {
  const f = fixture();
  const rings = f.arm({load(array,i) {
    const value = Atomics.load(array,i);
    Atomics.store(array,i,value+1);
    return value;
  }});
  f.publish('vi',7,20);
  f.publish('swap',7,21);
  assert.throws(rings.read,/torn entry/);
  f.off();
});
