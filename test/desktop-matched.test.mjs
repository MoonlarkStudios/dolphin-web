// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fixture} from './build-fixture.mjs';
import {checkCores, checkPairs, pairedTrials} from './desktop/matched-hosts.mjs';
import {replayTrial} from './playback-fixture.mjs';

const affinity = ['2-3','2-5'], siblings = ['2,14','3,15','4,16','5,17'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function desktop({scene, cpus}, id) {
  const timeline = Array.from({length:1441}, (_, i) => id + i * 16.7);
  const fresh = ['C','E'].includes(scene) ? 120 : 240;
  return {target:'desktop', cpusAllowedList:cpus, polls:80,
    data:{fields:1440, warmup:300, cpu:'JIT64', renderer:'Vulkan', frequency:486000000,
      speed:1, syncOnIdle:true, fused:1, dualCore:true, adapter:'Hardware GPU', hash:1, polls:1,
      timeline, samples:Array.from({length:7}, (_, i) => ({
        wall:timeline[240*i], ticks:500 + 1945944000*i, cpu:100 + 5*i,
        presents:300 + 240*i, newPresents:100 + fresh*i
      }))}};
}

function worker({scene, cpus}, id) {
  const row = replayTrial(scene, 'region-continue', 30);
  row.target = 'emulatorjs-worker';
  row.bootMs = id;
  const g = row.guest;
  g.slowFields = 1;
  g.fieldP99Ms = 21;
  g.periods.forEach((p, i) => p.slowFields = Number(i === 2));
  delete g.thread.admission;
  g.thread.all.offCpuMs = 23964;
  g.thread.scheduler = {cpusAllowedList:cpus, polls:500, pollCpuMs:25, startBracketMs:51, endBracketMs:50,
    runQueueMinMs:100, runQueueMaxMs:120, otherOffCpuMinMs:23844, otherOffCpuMaxMs:23864,
    voluntaryMin:20, voluntaryMax:20, involuntaryMin:2, involuntaryMax:3};
  const audio = {seconds:5, buffers:80, nonSilent:24, uncoveredMs:0, worstGapMs:0, gapsOver1Ms:0};
  Object.assign(row.profile, {nativeProfileBeforeLoad:true, run:{calls:45,workerCalls:45}, audio,
    presentation:{new:80, older:0, newHz:20}, continuity:{source:'openal', driftMs:0, warmup:audio,
      gameplay:{...audio, seconds:24.024}, refill:{policy:'normal', boosts:0, resetMs:0, firstMs:0,
        startupGapMs:0, leadP50Ms:30, leadP95Ms:45}}});
  return row;
}

function campaign(t) {
  const out = fixture(t);
  const trials = pairedTrials(affinity);
  const data = trials.map((trial, i) => (trial.target === 'desktop' ? desktop : worker)(trial, i));
  const update = (i, mutate) => {
    const row = structuredClone(data[i]);
    mutate?.(row);
    const bytes = JSON.stringify({file:trials[i].file, inputs:digest('inputs'), build:digest('test'), result:row});
    writeFileSync(join(out, trials[i].file), bytes);
    return [trials[i].file, digest(bytes)];
  };
  const reports = data.map((_, i) => update(i));
  const check = (changes = {}) => {
    writeFileSync(join(out, 'suite.json'), JSON.stringify({affinity, siblings, reports,
      build:digest('test'), inputs:digest('inputs'), ...changes}));
    return checkPairs(out);
  };
  const corrupt = (i, mutate) => {
    const rows = [...reports];
    rows[i] = update(i, mutate);
    try { return check({reports:rows}); } finally { update(i); }
  };
  return {reports, check, corrupt, update};
}

test('only the normal mode 30 worker is paired, on separate physical cores in both orders', () => {
  checkCores('2-5', siblings);
  assert.throws(() => checkCores('2-5', ['2-3','2-3','4,16','5,17']), /physical/);
  assert.throws(() => pairedTrials(['0-1','2-5']), /nested/);
  const trials = pairedTrials(affinity);
  assert.equal(trials.length, 24);
  const names = trials.map(t => [t.target, t.cpus].join('/'));
  assert.deepEqual(names.slice(0,4), names.slice(-4).reverse());
  assert.equal(new Set(trials.map(t => t.file)).size, 24);
  for (const trial of trials.filter(t => t.target !== 'desktop'))
    assert.deepEqual([trial.target,trial.arm,trial.refill], ['emulatorjs-worker','continue','normal']);
});

test('native and worker compare actual thread CPU per guest second and keep cadence explicit', t => {
  const {check, corrupt} = campaign(t);
  const rows = check();
  assert.equal(rows.length, 12);
  assert.equal(rows.map(r => r.scene).join(''), 'DDAABBEECCDD');
  assert.ok(rows.every(r => r.cpuRatio === 2 && r.native.cpuMsPerGuestSecond === 30 / 24.024));
  assert.equal(rows[0].emulatorjs.repeated, 1);
  assert.equal(rows[0].emulatorjs.slow, 1);
  for (const r of rows.filter(r => r.cadence === 'half'))
    assert.deepEqual([r.native.fresh, r.native.repeated, r.emulatorjs.repeated], [720,720,720]);
  // One pending native swap is distinct from a duplicate.
  const [boundary] = corrupt(0, r => { r.data.samples[6].newPresents--; r.data.samples[6].presents--; });
  assert.equal(boundary.native.fresh, 1439);
  assert.equal(boundary.native.repeated, 0);
});

test('paired validation rejects wrong policies, replay inputs, clocks, affinity and cadences', t => {
  const {corrupt} = campaign(t);
  for (const mutate of [
    r => r.data.hash++, r => r.data.polls++, r => r.data.fused--, r => r.data.speed--,
    r => r.data.syncOnIdle = false, r => r.data.samples[3].ticks += 81001,
    r => r.data.samples[2].cpu += 4500, r => r.data.samples[4].presents += 2,
    r => r.cpusAllowedList = '2-5', r => r.data.cpu = 'Interpreter', r => r.polls = 0
  ]) assert.throws(() => corrupt(0, mutate));
  for (const mutate of [
    r => r.guest.periods[1].slowFields++, r => r.guest.dispatch--, r => r.guest.thread.all.cpuMs++,
    r => r.guest.thread.scheduler.cpusAllowedList = '2-5', r => r.profile.continuity.refill.policy = 'low',
    r => r.guest.hash++, r => r.guest.periods[0].ticks += 81001
  ]) assert.throws(() => corrupt(1, mutate));
  assert.throws(() => corrupt(12, r => r.data.samples[5].newPresents -= 2), /cadence/);
});

test('offline validation binds the report order, uniqueness and build/input digests', t => {
  const {reports, check, update} = campaign(t);
  assert.throws(() => check({reports:reports.slice(1)}), /Missing/);
  assert.throws(() => check({reports:reports.toReversed()}), /order/);
  assert.throws(() => check({reports:[reports[1], ...reports.slice(1)]}), /reused/);
  assert.throws(() => check({build:123}), /Missing/);
  assert.throws(() => check({inputs:null}), /Missing/);
  assert.throws(() => check({inputs:digest('other')}), /identity/);
  assert.throws(() => check({build:digest('other')}), /identity/);
  update(1, r => r.bootMs++);
  assert.throws(() => check(), /Changed/);
});
