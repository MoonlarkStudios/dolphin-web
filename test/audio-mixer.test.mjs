// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {mixerWindow, traceMixer, waitWithAudio} from './audio-mixer.mjs';
import {checkProvenance} from './audio-startup.mjs';

test('a producer snapshot closes once at the first sample past the epoch deadline', () => {
  let now = 50;
  const reads = [];
  const probe = mixerWindow(() => 0, () => now, (channel, metric) => {
    reads.push([channel,metric]);
    return channel ? 0 : [15,6,2,1,18,0][metric];
  }, () => 2350);
  assert.equal(probe.active(2), false);
  probe.begin(2, 2400);
  assert.equal(probe.active(2), true);
  assert.equal(probe.active(4), false);
  assert.equal(probe.sample().provenance, undefined);
  now += 5000;
  assert.equal(probe.active(2), false);
  const report = probe.sample().provenance;
  assert.equal(probe.sample().provenance, report);
  assert.deepEqual(reads, [0,1].flatMap(i => [0,1,2,3,5,4].map(m => [i,m])));
  assert.equal(probe.sample().ringFrames, 2350);
  assert.equal(probe.sample().followup, undefined);
  now += 1002;
  assert.equal(probe.sample().followup.lateMs, 2);
  assert.equal(probe.sample().followup.ringFrames, 2350);
  assert.equal(reads.length, 24);
  assert.deepEqual(report.dma, {fresh:15,replayed:6,stale:2,skipped:1,published:18,dropped:0});
  checkProvenance(report);
  for (const bad of [{published:17},{fresh:0},{replayed:-1},{stale:0xffffffff},{pc:1}])
    assert.throws(() => checkProvenance({...report, dma:{...report.dma,...bad}}), /provenance/);
  probe.begin(4, 2400);
  assert.equal(probe.sample().provenance, undefined);
});

test('mixer deltas wrap and exclude the first late pull after a stall', () => {
  let now = 20;
  const counters = [-2, 10];
  const probe = mixerWindow(i => counters[i], () => now);
  assert.equal(probe.sample(), undefined);
  probe.begin(2, 5760);
  now += 4999;
  probe.field('waitMs', now - 90);
  probe.field('waitMs', now - 4);
  probe.refill({refill:() => 834});
  assert.equal(probe.sample().skips, null);
  counters[0] = 1;
  counters[1] += 15;
  now += 800;
  probe.sample();
  counters[1] += 10;
  probe.refill({refill:() => 34});
  probe.field('waitMs', 4820);
  assert.deepEqual(probe.sample(), {epoch:2, target:5760, skips:3, fills:15, waitMs:200,
    stepMs:0, slices:1, refilled:834});
  probe.begin(4, 1920);
  assert.equal(probe.sample().fills, null);
  now += 5000;
  assert.deepEqual(probe.sample(), {epoch:4, target:1920, skips:0, fills:0, waitMs:0,
    stepMs:0, slices:0, refilled:0});
});

test('only a pending slice services audio and terminal statuses propagate unchanged', () => {
  for (const end of [0, 1, 6]) {
    const values = [-1, -1, end];
    const calls = [];
    const core = {_browser_wait_slice() { calls.push('poll'); return values.shift(); }};
    const producer = {refill() { calls.push('mix'); return 42; }};
    const startup = {refill:p => calls.push(p.refill())};
    assert.equal(waitWithAudio(core, producer, startup), end);
    assert.deepEqual(calls, ['poll', 'mix', 42, 'poll', 'mix', 42, 'poll']);
  }
});

test('only the restored candidate uses admission slices', () => {
  assert.throws(() => mixerWindow(undefined), /Missing mixer queue counters/);
  const source = readFileSync('browser/runtime.js', 'utf8');
  const result = traceMixer(source, 'serviced');
  assert.doesNotMatch(result, /_browser_audio_(depth|counter)/);
  assert.match(result, /restored \? waitWithAudio.*: core\._browser_wait\(\)/);
  assert.match(result, /afterAudioChange\(producer\.setMuted/);
  assert.match(traceMixer(source, 'observe'), /check\(core\._browser_wait\(\)\)/);
  assert.throws(() => traceMixer(source, 'bad'), /startup mode/);
  assert.throws(() => traceMixer(result, 'serviced'), /Unexpected direct mixer source/);
});
