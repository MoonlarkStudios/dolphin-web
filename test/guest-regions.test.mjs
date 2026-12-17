// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkPreparation, checkRegions, regionMode} from './guest-regions.mjs';
import {standaloneVariants} from '../scripts/guest-variants.mjs';
import {compareQueue, compareRegionFe} from './compare-region-fe.mjs';
import {compareRegions} from './compare-regions.mjs';
import {comparePlayback, compareSuite} from './compare-playback.mjs';
import {checkSuite, fixtures, playbackEnv} from './playback-suite.mjs';
import {guestVariant} from './guest.mjs';

test('the target selects the region binary and only the diagnostic can count scanner modes', () => {
  const resolve = (name, player) => guestVariant(name, {guest:true, targets:[player], control:'sync-idle'});
  assert.equal(resolve('regions', 'webgpu').mode, 20);
  const variant = resolve('regions', 'direct');
  assert.equal(variant.mode, 21);
  const opts = {variant, control:'sync-idle', traceGuest:true, pictures:true};
  for (const mode of ['off', 'on', 'diagnostic']) assert.equal(regionMode(mode, opts), mode);
  for (const change of [{pictures:false}, {recovery:true}, {traceGuest:false}, {sampleCpu:true},
    {control:'unlimited'}])
    assert.throws(() => regionMode('on', {...opts, ...change}), /BENCH_REGIONS/);
  const scanner = {...opts, variant:resolve('region-modes', 'direct')};
  assert.equal(scanner.variant.mode, 22);
  assert.equal(regionMode('diagnostic', scanner), 'diagnostic');
  for (const mode of ['off', 'on', undefined])
    assert.throws(() => regionMode(mode, scanner), /BENCH_REGIONS/);
  assert.throws(() => resolve('region-modes', 'webgpu'), /BENCH_VARIANT/);
  const fe = resolve('region-fe', 'direct');
  assert.equal(fe.mode, 23);
  assert.equal(regionMode('on', {...opts, variant:fe}), 'on');
  assert.throws(() => resolve('region-fe', 'webgpu'), /BENCH_VARIANT/);
  assert.equal(resolve('region-audio', 'direct').mode, 24);
  assert.throws(() => resolve('region-audio', 'webgpu'), /BENCH_VARIANT/);
  const msr = resolve('region-msr', 'direct');
  assert.equal(msr.mode, 25);
  assert.equal(msr.mixer, undefined);
  assert.equal(msr.transitions, true);
  assert.equal(msr.boundaries, true);
  assert.equal(fe.transitions, true);
  assert.throws(() => resolve('region-msr', 'webgpu'), /BENCH_VARIANT/);
  const xer = resolve('region-xer', 'direct');
  assert.deepEqual(xer, {...msr, mode:26});
  assert.equal(regionMode('diagnostic', {...opts, variant:xer}), 'diagnostic');
  assert.throws(() => resolve('region-xer', 'webgpu'), /BENCH_VARIANT/);
  const probe = resolve('region-returns', 'direct');
  assert.deepEqual(probe, {...xer, mode:27, returns:true});
  assert.equal(regionMode('diagnostic', {...opts, variant:probe}), 'diagnostic');
  for (const mode of ['off', 'on', undefined])
    assert.throws(() => regionMode(mode, {...opts, variant:probe}), /BENCH_REGIONS/);
  assert.throws(() => resolve('region-returns', 'webgpu'), /BENCH_VARIANT/);
  const rfi = resolve('region-rfi', 'direct');
  assert.deepEqual(rfi, {...xer, mode:28, rfi:true});
  for (const mode of ['on', 'diagnostic'])
    assert.equal(regionMode(mode, {...opts, variant:rfi}), mode);
  assert.throws(() => resolve('region-rfi', 'webgpu'), /BENCH_VARIANT/);
  const unmatched = resolve('region-unmatched', 'direct');
  assert.deepEqual(unmatched, {...rfi, mode:29, unmatched:true});
  assert.equal(regionMode('diagnostic', {...opts, variant:unmatched}), 'diagnostic');
  for (const mode of ['off', 'on', undefined])
    assert.throws(() => regionMode(mode, {...opts, variant:unmatched}), /BENCH_REGIONS/);
  assert.throws(() => resolve('region-unmatched', 'webgpu'), /BENCH_VARIANT/);
  const continuation = resolve('region-continue', 'direct');
  assert.deepEqual(continuation, {...rfi, mode:30, continuation:true});
  for (const mode of ['on', 'diagnostic'])
    assert.equal(regionMode(mode, {...opts, variant:continuation}), mode);
});

test('only diagnostic FE trials report both complete transition histograms', () => {
  const classes = {mtmsr:0,rfi:0,mftb:0,mffs:0,fpscrWrite:0,spr:0,cache:0,branch:0,load:0,
    store:0,fp:0,integer:0,other:0,unknown:0};
  const entry = {sites:0,total:0,top1:0,top8:0,top64:0,classes};
  const exit = {sites:10,total:50,top1:10,top8:45,top64:50,classes:{...classes,mtmsr:50}};
  const row = {...diagnostic(), chainMissing:50, transitions:{entry,exit}};
  const check = value => checkRegions(value, 'diagnostic', {transitions:true});
  check(row);
  const msr = value => checkRegions(value, 'diagnostic', {transitions:true, boundaries:true});
  msr({...row, boundaries:{}});
  assert.throws(() => msr(row), /boundaries/);
  assert.throws(() => check({...row, boundaries:{}}), /boundaries/);
  assert.throws(() => checkRegions({diagnostic:false, boundaries:{}}, 'on', {transitions:true, boundaries:true}), /boundaries/);
  assert.throws(() => checkRegions(row, 'diagnostic'), /transitions/);
  assert.throws(() => check({...row, transitions:{exit}}), /transitions/);
  assert.throws(() => check({...row, chainMissing:49}), /transitions/);
  for (const change of [{sites:0},{top8:10},{top64:49},{top1:46},{top1:30,top8:40},
    {classes},{classes:{...exit.classes, pc:0}},{pc:1}])
    assert.throws(() => check({...row, transitions:{entry, exit:{...exit,...change}}}), /transitions/);
});

test('mode counts describe nested sets and independent FPSCR flags', () => {
  const modes = {scans:10, fe:8, otherwise:6, mapped:5, verified:1, enabled:4, pending:4, partial:2, fp:3};
  const row = {...diagnostic(), modes};
  checkRegions(row, 'diagnostic', {modes:true});
  assert.throws(() => checkRegions(row, 'diagnostic'), /mode counters/);
  assert.throws(() => checkRegions(diagnostic(), 'diagnostic', {modes:true}), /mode counters/);
  for (const change of [{scans:0}, {fe:11}, {otherwise:9}, {mapped:7}, {enabled:6}, {pending:-1},
    {partial:3}, {fp:4}, {verified:undefined}])
    assert.throws(() => checkRegions({...row, modes:{...modes, ...change}}, 'diagnostic', {modes:true}),
      /mode counters/);
});

test('region runs require an explicit mode, dedicated core and clean thread trace', () => {
  const opts = {variant:standaloneVariants.get('regions'), control:'unlimited', traceGuest:true};
  assert.equal(regionMode(undefined, {}), undefined);
  for (const mode of ['off', 'on', 'diagnostic']) assert.equal(regionMode(mode, opts), mode);
  assert.equal(regionMode('on', {...opts, control:'sync-idle'}), 'on');
  for (const change of [{control:undefined}, {sampleCpu:true}, {traceGuest:false}, {variant:undefined}])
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

function diagnostic() {
  return {...snapshots(true), diagnostic:true, totalCycles:100, idleCycles:10,
    regionCycles:0, calls:0, notEntry:0, stops:0, modeRefusals:2, falseHits:0,
    chainBreaks:0, chained:0, chainBudget:0, chainMissing:0, chainRefused:0,
    le:0, fe0:2, fe1:2, lsqeOff:0};
}

test('unmatched diagnostics reconcile status totals, reachability and destination counts', () => {
  const base = {...diagnostic(), calls:12, notEntry:1, stops:2,
    rfi:{completed:3, slow:1, trapped:1, interpreted:5}};
  const sample = {continued:1, notEntry:1, stops:2, rfi:3, unknown:0, escaped:5,
    live:4, verified:3, guardReady:4, ready:2, sites:3, top1:2, top8:5, top64:5,
    direct:1, indirect:2, other:1, unavailable:1, frameMisses:15, depthCap:0};
  const flags = {rfi:true, unmatched:true};
  const check = unmatched => checkRegions({...base, unmatched}, 'diagnostic', flags);
  check(sample);
  for (const change of [{continued:2}, {notEntry:0, stops:3}, {rfi:2, continued:2},
    {unknown:1, continued:0}, {live:6}, {verified:5}, {ready:1}, {ready:4}, {direct:2},
    {top1:4}, {top64:4}, {frameMisses:4}, {frameMisses:0x100000000}, {depthCap:-1}, {pc:1}])
    assert.throws(() => check({...sample,...change}), /unmatched/);
  assert.throws(() => check(), /unmatched/);
  assert.throws(() => checkRegions({...base, unmatched:sample}, 'diagnostic', {rfi:true}), /unmatched/);
  assert.throws(() => checkRegions(snapshots(true), 'on', flags), /unmatched/);
});

test('bounded continuations never account for more than one additional invocation', () => {
  const flags = {rfi:true, continuation:true};
  const base = {...diagnostic(), calls:10, stops:1, notEntry:1, chained:5,
    rfi:{completed:1, slow:1, trapped:1, interpreted:0}};
  const valid = {initial:6, fragments:5, fragmentNotEntry:0, escaped:5, resumed:4, escapedAgain:2,
    notEntry:1, slowChains:0};
  const check = (continuation, overrides) => checkRegions({...base, continuation, ...overrides}, 'diagnostic', flags);
  check(valid);
  check({...valid, initial:10, escaped:0, resumed:0, escapedAgain:0, notEntry:0});
  check({...valid, fragments:6, fragmentNotEntry:1, notEntry:0, slowChains:5});
  for (const change of [{escaped:4, resumed:5, initial:5}, {escaped:7}, {resumed:2, initial:8}, {escapedAgain:3},
    {initial:5}, {fragments:7}, {fragments:6, notEntry:0}, {fragmentNotEntry:1},
    {slowChains:6}, {slowChains:-1}, {slowChains:undefined},
    {fragmentNotEntry:1, fragments:0, notEntry:0}, {fragments:undefined},
    {notEntry:2}, {resumed:4.5}, {pc:0}])
    assert.throws(() => check({...valid, ...change}), /continuation/);
  assert.throws(() => check(valid, {chained:3}), /continuation/);
  assert.throws(() => check(undefined), /continuation/);
  assert.throws(() => checkRegions({...base, continuation:valid}, 'diagnostic', {rfi:true}), /continuation/);
  assert.throws(() => checkRegions({...snapshots(true), continuation:valid}, 'on', flags), /continuation/);
});

test('rfi diagnostics reconcile completions and helper stops independently of cached callbacks', () => {
  const base = {...diagnostic(), calls:10, notEntry:1, stops:2};
  const rfi = {completed:7, slow:5, trapped:2, interpreted:80};
  const check = counters => checkRegions({...base,rfi:counters}, 'diagnostic', {rfi:true});
  check(rfi);
  check({...rfi, completed:0, slow:2});
  for (const change of [{completed:8}, {slow:10}, {slow:1}, {trapped:3}, {interpreted:-1},
    {completed:6.5}, {interpreted:undefined}, {pc:0}])
    assert.throws(() => check({...rfi, ...change}), /rfi/);
  assert.throws(() => check(undefined), /rfi/);
  assert.throws(() => checkRegions({...base,rfi}, 'diagnostic'), /rfi/);
  assert.throws(() => checkRegions({...snapshots(true),rfi}, 'on', {rfi:true}), /rfi/);
});

test('diagnostic accepts zero execution with overlapping guard refusals', () => {
  const diag = diagnostic();
  checkRegions(diag, 'diagnostic');
  checkRegions({...diag, calls:10, notEntry:2, stops:8, regionCycles:90}, 'diagnostic');
  for (const change of [{diagnostic:false}, {notEntry:1}, {modeRefusals:1}, {totalCycles:10},
    {calls:1, regionCycles:91}, {regionCycles:1}, {chainMissing:undefined}, {le:-1}])
    assert.throws(() => checkRegions({...diag, ...change}, 'diagnostic'), /region/i);
});

test('warm comparisons require opposite orders, matched installs and identical guest work', () => {
  const trial = mode => {
    const cold = {first:true, loaded:0, compiled:8, deferred:2, refused:0, total:10, ms:17};
    const warm = mode === 'off' ? undefined : {...cold, first:false, loaded:8, compiled:0};
    const diag = mode === 'diagnostic';
    return {target:'webgpu', variant:'regions', preparation:{mode, cold, warm},
      control:'unlimited', browser:'test', holdA:true, profile:{jitOffThread:true},
      speedPercent:diag ? null : 100, guest:{speed:0, mask:2, syncOnIdle:true, dispatch:20,
        fields:1440, warmup:300, hash:22, polls:2, fused:0, newPresents:1440,
        periods:Array.from({length:6}, () => ({ticks:900000, newPresents:240})),
        wallMs:mode === 'off' ? 200 : 250, thread:{all:{cpuMs:mode === 'off' ? 100 : 50}},
        regions:diag ? diagnostic() : snapshots(mode === 'on')}};
  };
  const rows = () => ['off', 'on', 'on', 'off', 'diagnostic'].map(trial);
  const expected = {cpuChangePercent:-50, wallChangePercent:25};
  assert.deepEqual(compareRegions(rows()), {offFirst:expected, onFirst:expected, nonIdleRegionPercent:0});
  const paced = rows();
  for (const row of paced) {
    row.control = 'sync-idle';
    row.guest.speed = 1;
  }
  compareRegions(paced);
  paced[0].control = 'unlimited';
  paced[0].guest.speed = 0;
  assert.throws(() => compareRegions(paced), /configuration/);
  assert.throws(() => compareRegions(rows().slice(1)), /two region pairs/);
  for (const change of [
    r => r.reverse(), r => r[1].guest.hash++, r => r[1].guest.periods[1].ticks *= 2,
    r => r[2].browser = 'other', r => r[2].preparation.warm.loaded--,
    r => r[0].preparation.cold.total++, r => r[3].guest.newPresents--,
    r => r[3].guest.periods[1].newPresents--, r => r[4].speedPercent = 100,
    r => Object.assign(r[4].guest.regions, {bytes:1234, startBytes:1234})
  ]) {
    const altered = rows();
    change(altered);
    assert.throws(() => compareRegions(altered));
  }
});

function directTrial(mode, index) {
  const off = mode === 'off', diag = mode === 'diagnostic', scan = index === 5;
  const prepared = off ? undefined : {state:'ready', total:9, compiled:7, deferred:2, modules:7,
    entries:100, codeBytes:1111, bytes:2000, declined:0, stale:0, invalid:0, refused:0, ms:100};
  const regions = {...(diag ? diagnostic() : snapshots(!off)), hleRefused:0, startHleRefused:0,
    queued:off ? 0 : 7, startQueued:off ? 0 : 7, live:off ? 0 : 7, startLive:off ? 0 : 7};
  if (scan) regions.modes = {scans:100, fe:20, otherwise:18, mapped:9, verified:2, enabled:0,
    pending:0, partial:1, fp:8};
  return {target:'direct', variant:scan ? 'region-modes' : 'regions', preparation:{mode, prepared},
    control:'sync-idle', browser:'test', holdA:true, speedPercent:diag ? null : 100,
    gpu:{direct:true, readbacks:0, missPipe:0, missBg:0, skipDraw:0},
    guest:{speed:0, mask:1, syncOnIdle:true, dispatch:scan ? 22 : 21, recovery:false, syncBudgetUs:0,
      fields:1440, warmup:300, hash:1, polls:1, fused:1, newPresents:1440, regions,
      periods:Array.from({length:6}, () => ({ticks:800000, newPresents:240})),
      wallMs:100, thread:{all:{cpuMs:50}, admission:{}, pictures:{fresh:{fields:1440},
        pending:{fields:0}, duplicate:{fields:0}, noOutput:{fields:0}}}}};
}

test('direct comparisons require full CPU installation and picture traces for both diagnostics', () => {
  const build = () => ['off', 'on', 'on', 'off', 'diagnostic', 'diagnostic'].map(directTrial);
  assert.equal(compareRegions(build()).nonIdleRegionPercent, 0);
  for (const change of [
    r => r.pop(), r => r[1].preparation.prepared.modules--,
    r => r[2].guest.thread.pictures.fresh.fields--, r => r[3].guest.thread.pictures.pending.fields++,
    r => r[4].preparation.prepared.stale++, r => r[5].guest.dispatch--,
    r => r[0].preparation.prepared = r[1].preparation.prepared,
    r => r[5].preparation.prepared.bytes++, r => r[3].gpu.readbacks++,
    r => r[1].preparation.prepared.total++, r => r[4].preparation.prepared.codeBytes--,
    r => r[1].guest.regions.dropped++, r => r[1].guest.recovery = true
  ]) {
    const rows = build();
    change(rows);
    assert.throws(() => compareRegions(rows));
  }
});

function guardedTrials(half = false) {
  return [false,true,true,false,false,true].map((fe, i) => {
    const row = directTrial(i < 4 ? 'on' : 'diagnostic');
    if (fe) {
      row.variant = 'region-fe';
      row.guest.dispatch = 23;
      // One fewer entry in the new plan.
      --row.preparation.prepared.entries;
      --row.guest.regions.startMapped;
      --row.guest.regions.mapped;
    }
    if (half) {
      row.guest.newPresents = 720;
      for (const period of row.guest.periods) period.newPresents = 120;
      const {fresh, duplicate} = row.guest.thread.pictures;
      fresh.fields = duplicate.fields = 720;
    }
    if (i < 4) row.profile = {display:{new:700, newHz:29.14, over50Ms:2, repeat:0, unknown:0, older:0, driftMs:0,
      dropped:10, queue:{mode:'observe', queued:710, shown:700, dropped:10, caughtUp:8,
        attempted:716, produced:710, rejected:6, kept:0, noEncoder:6, droppedNoBeginFrame:0, presentNoPass:0,
        waitingChange:0, waitP99Ms:18}}};
    return row;
  });
}

test('guarded region trials pin each plan and require the selected picture cadence', () => {
  for (const cadence of ['full', 'half']) {
    const build = () => guardedTrials(cadence === 'half');
    assert.equal(compareRegionFe(build(), cadence).candidateShare, 0);
    assert.throws(() => compareRegionFe(build(), cadence === 'full' ? 'half' : 'full'));
    for (const change of [
      r => r[1].guest.dispatch--, r => r[1].guest.thread.pictures.duplicate.fields++,
      r => r[2].profile.display.queue.mode = 'bounded', r => r[3].profile.display.queue.rejected++,
      r => { delete r[2].profile.display.queue.kept; delete r[2].profile.display.queue.noEncoder; },
      r => r[2].profile.display.newHz = NaN,
      r => r[4].speedPercent = 100, r => r[5].preparation.prepared.bytes++,
      r => r[5].guest.hash++, r => r[1].guest.periods[1].newPresents--,
      r => r[2].guest.thread.pictures.noOutput.fields++, r => r.reverse()
    ]) {
      const rows = build();
      change(rows);
      assert.throws(() => compareRegionFe(rows, cadence));
    }
  }
});

test('presentation comparisons hold the compiler, plan and replay fixed', () => {
  const pair = guardedTrials().slice(1,3);
  pair[1].profile.display.queue.mode = 'bounded';
  assert.equal(compareQueue(pair, 'full').length, 2);
  assert.throws(() => compareQueue(pair, 'half'));
  assert.throws(() => compareQueue([...pair].reverse(), 'full'));
  for (const change of [{noEncoder:7}, {kept:1}, {noEncoder:undefined}]) {
    const bad = structuredClone(pair);
    Object.assign(bad[0].profile.display.queue, change);
    assert.throws(() => compareQueue(bad, 'full'));
  }
  pair[1].preparation.prepared.bytes++;
  assert.throws(() => compareQueue(pair, 'full'));
});

function playbackTrial(scene, arm) {
  const row = guardedTrials(scene === 'C' || scene === 'E')[1];
  const gpu = arm === 'both' || arm === 'gpu';
  const audio = arm === 'both' || arm === 'audio';
  const g = row.guest;
  g.mask = 0x8270000;
  g.thread.all.fields = 1440;
  g.thread.all.wallMs = 24024;
  row.seconds = g.wallMs / 1000;
  for (const [i,p] of g.periods.entries()) {
    p.ticks = 1945944000;
    p.wallMs = i === 5 ? 20 : 16;
  }
  g.ticks = 6 * 1945944000;
  g.guestSeconds = g.ticks / 486000000;
  row.speedPercent = g.guestSeconds * 100 / row.seconds;
  if (scene === 'D') {
    g.periods[1].newPresents -= 3;
    g.newPresents -= 3;
    g.thread.pictures.fresh.fields -= 3;
    g.thread.pictures.duplicate.fields = 3;
  }
  const p = row.profile;
  for (const group of Object.values(g.thread.pictures)) group.observedSwaps = group.fields;
  p.includesWarmup = true;
  p.captureVideo = false;
  p.audioUnderruns = 1;
  p.firstFiveSeconds = 1;
  p.display.validationScopes = 100;
  Object.assign(p.display.queue, {mode:'bounded', split:gpu ? 'on' : 'off', noProof:gpu ? 6 : 2,
    eligible:4, recovered:gpu ? 4 : 0, retired:gpu ? 2 : 0, nonAdjacent:0});
  p.startup = {mode:audio ? 'serviced' : 'observe', epoch:4, frames:240000, target:5760,
    prefill:128, firstSignal:256, initialFill:4096, consumed:239872, signalFrames:192000,
    longestQuiet:128, afterSignal:0, underruns:0, underrunFrames:0, longestGap:0, gaps:0,
    skips:1, fills:4, slices:audio ? 1 : 0, refilled:audio ? 64 : 0, waitMs:100, stepMs:1};
  return row;
}

test('five-scene playback keeps controls, half cadence, stress and attribution separate', () => {
  const results = compareSuite(playbackTrial);
  assert.equal(results.length, 12);
  assert.equal(results.filter(r => r.scene === 'A').length, 4);
  assert.equal(results.filter(r => r.fresh === 720).length, 4);
  assert.equal(results.filter(r => r.speedPercent === null && r.duplicate === 3).length, 2);
  const stress = playbackTrial('D', 'control');
  assert.throws(() => comparePlayback(stress, stress, 'full', 'control'));
  assert.throws(() => comparePlayback(stress, stress, 'half', 'control'));
  const env = playbackEnv({BENCH_CPU:'1', BENCH_SPLIT:'bad', PATH:'bin'}, 'audio', 'disc', 'save');
  assert.equal(env.BENCH_CPU, undefined);
  assert.equal(env.BENCH_SPLIT, 'off');
  assert.equal(env.BENCH_AUDIO_START, 'serviced');
  assert.equal(env.PATH, 'bin');
});

test('refuse mismatched playback arms, dropped evidence and mixed browser versions', () => {
  for (const alter of [
    r => r.profile.startup.epoch++, r => r.profile.startup.mode = 'observe',
    r => r.profile.display.queue.split = 'off', r => r.profile.display.validationScopes = 0,
    r => r.profile.display.queue.retired = 5, r => r.profile.firstFiveSeconds++,
    r => r.profile.startup.underrunFrames++, r => r.profile.display.queue.noEncoder--,
    r => r.guest.periods[0].ticks++, r => r.speedPercent++, r => r.guest.warmup--,
    r => r.guest.thread.pictures.fresh.observedSwaps--, r => r.profile.captureVideo = true,
    r => r.profile.includesWarmup = false, r => r.guest.thread.all.fields--,
    r => r.profile.display.newHz++, r => r.profile.display.over50Ms = 9999,
    r => r.guest.hash++, r => r.guest.thread.pictures.pending.fields++,
    r => r.preparation.prepared.bytes++, r => r.guest.periods[0].newPresents--
  ]) {
    assert.throws(() => compareSuite((scene, arm) => {
      const r = playbackTrial(scene, arm);
      if (scene === 'D' && arm === 'both') alter(r);
      return r;
    }));
  }
  assert.throws(() => compareSuite((scene, arm) =>
    ({...playbackTrial(scene, arm), browser:scene})), /browsers/);
});

test('private inputs must match and all five checkpoints must be distinct and stable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'playback-input-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const scene of 'ABCDE') {
    for (const ext of ['iso', 'sav']) writeFileSync(join(dir, scene + '.' + ext), scene.repeat(6));
  }
  const pinned = fixtures(dir);
  assert.equal(pinned.get('E')().length, 2);
  writeFileSync(join(dir,'E.sav'), 'AAAAAA more data');
  assert.throws(pinned.get('E'), /inputs changed/);
  assert.throws(() => fixtures(dir), /Mismatched/);
  writeFileSync(join(dir,'E.iso'), 'AAAAAA');
  assert.throws(() => fixtures(dir), /distinct/);
});

test('offline recheck detects reports copied between scenes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'playback-report-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const digests = {};
  const expected = compareSuite((scene, arm) => {
    const name = scene + '-' + arm + '.json';
    const row = {...playbackTrial(scene, arm), bootMs:scene.charCodeAt(0)};
    const bytes = JSON.stringify(row);
    writeFileSync(join(dir, name), bytes);
    digests[name] = createHash('sha256').update(bytes).digest('hex');
    return row;
  });
  writeFileSync(join(dir, 'suite.json'), JSON.stringify({build:'a'.repeat(64), digests}));
  assert.deepEqual(checkSuite(dir), expected);
  writeFileSync(join(dir, 'C-control.json'), JSON.stringify({...playbackTrial('E','control'), bootMs:69}));
  assert.throws(() => checkSuite(dir), /report changed/);
});
