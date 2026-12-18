// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {loadGuestAssets, guestVariant} from './guest.mjs';
import {checkRefillTrace} from './refill-trace.mjs';
import {checkService, readService, selectService, serviceMode} from './worker-service.mjs';

const variant = guestVariant('region-rfi', {targets:['emulatorjs-worker'], guest:true, control:'sync-idle'});
const options = {variant, refill:'normal', refillTrace:'1'};

test('worker service requires a prearmed normal RFI diagnostic and its own verified package', () => {
  assert.equal(serviceMode(undefined, {}), undefined);
  for (const mode of ['observe','pull']) {
    assert.equal(serviceMode(mode, options), mode);
    for (const patch of [{refill:'low'}, {refillTrace:undefined}, {lateProfile:'1'}, {variant:undefined},
      {variant:{...variant, folder:'region-continue/'}}, {variant:{...variant, build:'direct-regions'}}])
      assert.throws(() => serviceMode(mode, {...options, ...patch}), /BENCH_SERVICE/);
  }
  assert.throws(() => serviceMode('on', options), /BENCH_SERVICE/);
  assert.throws(() => checkRefillTrace({service:{}}, {}, false), /refill trace/);
  const hash = s => createHash('sha256').update(s).digest('hex');
  const paths = ['region-rfi','region-continue','region-service'].map(name => name + '/dolphin-thread-wasm.data');
  const manifest = Object.fromEntries(paths.map(f => [f, hash(f)]));
  const load = () => loadGuestAssets(file => file === 'digests.json' ? JSON.stringify(manifest) : Buffer.from(file),
    {variant:{...variant, folder:'region-service/'}, linked:true});
  assert.equal(load().assets.get('/data/cores/dolphin-thread-wasm.data').body.toString(), paths[2]);
  for (const invalid of [undefined, hash(paths[0]), hash(paths[1]), hash('stale')]) {
    manifest[paths[2]] = invalid;
    assert.throws(load, /build mismatch|archive/);
  }
});

function sample() {
  return {mode:'pull', fields:300, slices:600, delayed:50, ready:13, checks:24,
    pulls:9, frames:2304, debited:2304, peak:{field:2, ms:1600, slices:190, frames:0,
      dmaPublished:1, streamPublished:4, dmaReady:0, streamReady:1, pairedReady:0},
    dma:{fresh:17, replayed:0, stale:0}, stream:{fresh:5, replayed:0, stale:0},
    allDma:{fresh:300, replayed:100, stale:15}, allStream:{fresh:520, replayed:170, stale:31}};
}

test('the service selector and result are independently serializable and fail closed', () => {
  const core = {UTF8ToString:s => s};
  const context = {window:{EJS_emulator:{Module:core}}};
  const select = () => runInNewContext('(' + selectService + ')("pull")', context);
  const read = () => runInNewContext('(' + readService + ')()', context);
  assert.throws(select, /unavailable/);
  core._DolphinGuestServiceStats = () => null;
  core._DolphinGuestService = n => Number(n === 2);
  select();
  assert.throws(read, /repay/);
  core._DolphinGuestServiceStats = () => JSON.stringify(sample());
  assert.throws(select, /unavailable/);
  checkService(read(), 'pull');
});

test('a service replay must conserve grants, avoid stale DMA and report bounded probes', () => {
  const observe = {...sample(), mode:'observe', ready:0, pulls:0, checks:0, frames:0, debited:0,
    dma:{fresh:0, replayed:0, stale:0}, stream:{fresh:0, replayed:0, stale:0}};
  checkService(observe, 'observe');
  checkService(sample(), 'pull');
  for (const mutate of [s => s.fields--, s => s.checks = 42, s => s.ready = 0, s => s.debited--,
    s => s.dma.replayed++, s => s.dma.stale++, s => s.peak.field = 300, s => s.peak.frames++,
    s => s.stream.fresh = -1, s => s.peak.ms = NaN, s => s.pulls = 1, s => s.allDma.fresh = 7,
    s => s.stream.replayed++, s => s.peak.pairedReady = 1, s => s.allStream = null]) {
    const changed = sample();
    mutate(changed);
    assert.throws(() => checkService(changed, 'pull'), /evidence/);
  }
  assert.throws(() => checkService({...sample(), mode:'observe'}, 'observe'), /evidence/);
});
