// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {traceMixer} from './audio-mixer.mjs';
import {admissionStalls, checkStalls, traceStalls} from './admission-stalls.mjs';

function fixture() {
  const buffer = new SharedArrayBuffer(512);
  const loads = new Uint32Array(buffer, 128, 16);
  loads[0] = 2;
  loads[9] = loads[10] = loads[11] = 0xffffffff;
  const stats = {jit:0xffffffff, dvd:0xffffffff, engaged:-1, enabled:false, live:0};
  function put(ptr, value) {
    const words = new Uint32Array(buffer, ptr, 2);
    words[0] = value;
    words[1] = Math.floor(value / 2 ** 32);
  }
  const core = {
    HEAPU8:new Uint8Array(buffer),
    _malloc(n) { assert.equal(n, 56); assert.equal(++stats.live, 1); return 64; },
    _free(p) { assert.equal(p, 64); assert.equal(--stats.live, 0); },
    _DolphinWeb_HarnessLoadStatsEnable(on) { stats.enabled = !!on; },
    _DolphinWeb_HarnessLoadStats:() => 128,
    _DolphinWeb_HarnessLoadStatsWords:() => 16,
    _GetPpcWasmJitEngagedFrame:() => stats.engaged,
    _DolphinWeb_JitTimeStats(ptr) { put(ptr + 4, stats.jit); },
    _DolphinWeb_DiscReadStats(ptr) { put(ptr + 28, stats.dvd); }
  };
  const probe = admissionStalls(core);
  function wait(i, duration = 1, engaged = stats.engaged) {
    const prior = probe.before();
    stats.jit += 4;
    stats.dvd += 2;
    loads[9] += 11;
    loads[10] += 4;
    loads[11] += 3;
    stats.engaged = engaged;
    probe.finish(prior, i * 20, i * 20 + duration);
    stats.jit += 1; // between admissions
  }
  return {probe, stats, loads, core, wait};
}

test('publish only 300 admissions, separate overlapping channels and bracket peak wait', () => {
  const {probe, stats, wait} = fixture();
  const mixer = {epoch:4};
  assert.equal(probe.before(), undefined);
  probe.begin();
  for (let i = 0; i < 300; ++i) {
    assert.equal(probe.sample(mixer), mixer);
    // Previous boot may still report engaged when the first credits are granted.
    wait(i, i === 61 ? 18.25 : 1, i < 2 ? 900 : i < 61 ? -1 : 1000);
  }
  const result = probe.sample(mixer);
  const s = result.stalls;
  checkStalls(s);
  assert.equal(result.epoch, 4);
  assert.equal(s.admissions, 300);
  assert.equal(s.engagedAt, 61);
  assert.deepEqual([s.opening.count, s.before.count, s.crossing.count, s.after.count], [3,58,1,238]);
  const peak = {waitUs:18250, jitUs:4, dvdUs:2, pipelineUs:11, translationUs:7};
  assert.deepEqual(s.peak, {index:61, phase:'crossing', ...peak});
  assert.deepEqual(s.crossing, {count:1, ...peak});
  assert.deepEqual(s.opening, {count:3, waitUs:3000, jitUs:12, dvdUs:6, pipelineUs:33, translationUs:21});
  assert.deepEqual(s.span, {wallUs:5981000, jitUs:1499, dvdUs:600, pipelineUs:3300, translationUs:2100});
  assert.equal(probe.before(), undefined);
  assert.equal(stats.live, 0);
  assert.equal(stats.enabled, false);
});

test('immediate engagement, between-wait transition and repeated restores never mix epochs', () => {
  const {probe, stats, wait} = fixture();
  for (const index of [2, 70]) {
    probe.begin();
    stats.engaged = -1;
    assert.equal(probe.sample({}).stalls, undefined);
    for (let i = 0; i < 300; ++i) {
      if (i === index) stats.engaged = 0;
      wait(i);
    }
    const s = probe.sample({}).stalls;
    checkStalls(s);
    assert.equal(s.engagedAt, index);
    assert.equal(s.crossing.count, 0);
    assert.equal(s.after.count, 300 - Math.max(3, index));
    assert.equal(s.peak.index, 0);
  }
  probe.begin();
  probe.begin();
  probe.stop();
  assert.equal(stats.live, 0);
  assert.equal(stats.enabled, false);
});

test('reject unexpected layouts, JIT or DVD resets, lost and absent guard engagement', () => {
  const invalid = fixture();
  invalid.loads[0] = 1;
  assert.throws(invalid.probe.begin, /version/);
  for (const key of ['jit','dvd']) {
    const {probe, stats} = fixture();
    probe.begin();
    const prior = probe.before();
    stats[key] = 1;
    assert.throws(() => probe.finish(prior, 0, 1), /reset/);
    probe.stop();
  }
  const {probe, wait} = fixture();
  probe.begin();
  for (let i = 0; i < 3; ++i) wait(i, 0, 100);
  assert.throws(() => wait(3, 1, -1), /disengaged/);
  probe.begin();
  for (let i = 0; i < 299; ++i) wait(i);
  assert.throws(() => wait(299), /did not engage/);
  probe.stop();
});

test('compose with either mixer probe and reject drift or a second transform', () => {
  const runtime = readFileSync('browser/runtime.js', 'utf8');
  assert.throws(() => traceStalls(runtime), /Unexpected/);
  for (const mode of ['measured', 'reserve']) {
    const traced = traceStalls(traceMixer(runtime, mode));
    assert.match(traced, /audioQueuedFifoMs:core\._browser_audio_depth/);
    assert.match(traced, /core\._browser_audio_counter/);
    assert.match(traced, /restored \? waitWithAudio/);
    assert.match(traced, /mixerStartup:stalls.sample\(startup.sample\(\)\)/);
    assert.match(traced, /if \(counters\) stalls.finish/);
    assert.throws(() => traceStalls(traced), /Unexpected/);
  }
});

function sample(engagedAt = 60, peak = 60) {
  const {probe, wait} = fixture();
  probe.begin();
  for (let i = 0; i < 300; ++i) wait(i, i === peak ? 7 : 1, i < engagedAt ? -1 : 10);
  return probe.sample({}).stalls;
}

test('accept valid peaks in each phase and reject incomplete or contradictory timing evidence', () => {
  for (const peak of [0, 2, 3, 59, 60, 61, 299]) checkStalls(sample(60, peak));
  checkStalls(sample(299, 299));
  const good = sample();
  for (const change of [
    s => s.admissions--, s => s.engagedAt = null, s => s.engagedAt++,
    s => s.opening.count--, s => s.after.count++, s => s.crossing.count++,
    s => s.before.jitUs = -1, s => s.span.dvdUs = NaN, s => s.peak.waitUs = 0.1,
    s => delete s.after.translationUs, s => s.span.extra = 0,
    s => s.peak.index = 300, s => s.peak.index--, s => s.peak.phase = 'after',
    s => s.peak.pipelineUs--, s => s.peak.jitUs++, s => s.peak.waitUs++,
    s => s.before.waitUs = s.before.count * s.peak.waitUs,
    s => s.after.waitUs = s.after.count * s.peak.waitUs + 1,
    s => s.span.wallUs = 0, s => s.span.wallUs = 305849,
    s => s.span.dvdUs--, s => s.span.pipelineUs--,
    s => s.span.translationUs--, s => s.span.jitUs = 1199
  ]) {
    const bad = structuredClone(good);
    change(bad);
    assert.throws(() => checkStalls(bad), /admission/);
  }
  good.span.wallUs = 305850;
  checkStalls(good);
});

test('empty phases cannot contain hidden work or an attributed peak', () => {
  const s = sample(2, 2);
  checkStalls(s);
  s.before.jitUs++;
  assert.throws(() => checkStalls(s), /admission/);
  s.before.jitUs = 0;
  s.crossing.count = 1;
  s.after.count--;
  assert.throws(() => checkStalls(s), /admission/);
});
