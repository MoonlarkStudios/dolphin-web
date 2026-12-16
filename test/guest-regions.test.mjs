// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkPreparation, checkRegions, regionMode} from './guest-regions.mjs';
import {standaloneVariants} from '../scripts/guest-variants.mjs';

test('region runs require an explicit mode, dedicated core and clean thread trace', () => {
  const opts = {variant:standaloneVariants.get('regions'), control:'unlimited', traceGuest:true};
  assert.equal(regionMode(undefined, {}), undefined);
  for (const mode of ['off', 'on', 'diagnostic']) assert.equal(regionMode(mode, opts), mode);
  for (const change of [{control:'sync-idle'}, {sampleCpu:true}, {traceGuest:false}, {variant:undefined}])
    assert.throws(() => regionMode('on', {...opts, ...change}), /BENCH_REGIONS/);
  for (const mode of [undefined, '']) assert.throws(() => regionMode(mode, opts), /BENCH_REGIONS/);
});

test('a completed cold plan and cached warm installs are distinct evidence', () => {
  const cold = {first:true, loaded:0, total:20, compiled:18, deferred:2, refused:0, ms:99};
  const warm = {...cold, first:false, loaded:18, compiled:0};
  checkPreparation(cold, true);
  checkPreparation(warm, false);
  for (const change of [{first:false}, {compiled:0}, {loaded:1}, {ms:NaN}, {refused:-1}])
    assert.throws(() => checkPreparation({...cold, ...change}, true), /cold compilation/);
  for (const change of [{first:true}, {loaded:0}, {loaded:1.1}, {total:0}, {deferred:undefined}])
    assert.throws(() => checkPreparation({...warm, ...change}, false), /cold compilation/);
});

function snapshots(enabled) {
  const end = {enabled, chainEnabled:true, queued:enabled ? 8 : 0, installed:enabled ? 7 : 0,
    bytes:enabled ? 1111 : 0, live:enabled ? 6 : 0, mapped:enabled ? 100 : 0,
    refused:0, hleRefused:enabled ? 1 : 0, dropped:0, installMs:enabled ? 3.25 : 0};
  const start = Object.fromEntries(Object.entries(end).map(([key, value]) =>
    ['start' + key[0].toUpperCase() + key.slice(1), value]));
  return {...start, ...end, diagnostic:false};
}

test('region evidence requires CPU-side installation, distinct HLE refusals and clean timings', () => {
  const off = snapshots(false), on = snapshots(true);
  checkRegions(undefined);
  checkRegions(off, 'off');
  checkRegions(on, 'on');
  checkRegions({...on, dropped:1, live:5, mapped:80}, 'on');
  assert.throws(() => checkRegions(on), /mismatch/);
  assert.throws(() => checkRegions(on, 'off'), /installation/);
  assert.throws(() => checkRegions(off, 'on'), /installation/);
  for (const change of [{calls:0}, {le:1}, {diagnostic:true}, {startBytes:0}, {mapped:0},
    {live:8}, {startChainEnabled:false}, {startHleRefused:2}, {installMs:1}, {installed:6},
    {installed:8}, {startDropped:1}, {queued:9}, {refused:1}, {bytes:2111}, {installMs:4}])
    assert.throws(() => checkRegions({...on, ...change}, 'on'), /region/i);
});

test('diagnostic accepts zero execution with overlapping guard refusals', () => {
  const diag = {...snapshots(true), diagnostic:true, totalCycles:100, idleCycles:10,
    regionCycles:0, calls:0, notEntry:0, stops:0, modeRefusals:2, falseHits:0,
    chainBreaks:0, chained:0, chainBudget:0, chainMissing:0, chainRefused:0,
    le:0, fe0:2, fe1:2, lsqeOff:0};
  checkRegions(diag, 'diagnostic');
  checkRegions({...diag, calls:10, notEntry:2, stops:8, regionCycles:90}, 'diagnostic');
  for (const change of [{diagnostic:false}, {notEntry:1}, {modeRefusals:1}, {totalCycles:10},
    {calls:1, regionCycles:91}, {regionCycles:1}, {chainMissing:undefined}, {le:-1}])
    assert.throws(() => checkRegions({...diag, ...change}, 'diagnostic'), /region/i);
});
