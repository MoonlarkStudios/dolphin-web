// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {replayTrial} from './playback-fixture.mjs';
import {compareSuite} from './compare-playback.mjs';
import {checkSuite, playbackEnv} from './playback-suite.mjs';

function startup(mode) {
  const fifo = () => ({fresh:1100, replayed:100, stale:50, skipped:2, published:1110, dropped:0});
  const bucket = count => ({count, waitUs:count * 1000, jitUs:0, dvdUs:0, pipelineUs:0, translationUs:0});
  return {mode, epoch:4, frames:240000, target:5760, prefill:128, firstSignal:256, initialFill:4096,
    consumed:239872, signalFrames:192000, longestQuiet:128, afterSignal:0, underruns:0,
    underrunFrames:0, longestGap:0, gaps:0, skips:1, fills:4, slices:1, refilled:64,
    waitMs:1, stepMs:1, provenance:{dma:fifo(), streaming:fifo()},
    lateMs:1, ringFrames:1800,
    followup:{lateMs:3, ringFrames:5700, skips:1, fills:6, provenance:{dma:fifo(), streaming:fifo()}},
    stalls:{admissions:300, engagedAt:2, opening:bucket(3), before:bucket(0), crossing:bucket(0),
      after:bucket(297), span:{wallUs:5005000, jitUs:0, dvdUs:0, pipelineUs:0, translationUs:0},
      peak:{index:0, phase:'opening', waitUs:1000, jitUs:0, dvdUs:0, pipelineUs:0, translationUs:0}}};
}

function trial(scene, arm) {
  const queue = {mode:'bounded', split:'on', attempted:720, produced:720, queued:720, shown:720,
    kept:0, dropped:0, caughtUp:0, rejected:0, noEncoder:0, droppedNoBeginFrame:0, presentNoPass:0,
    waitingChange:0, waitP99Ms:18, noProof:0, nonAdjacent:0, eligible:10, recovered:10, retired:2};
  const display = {queue, validationScopes:100, new:720, newHz:720000/24024, over50Ms:2, dropped:0,
    repeat:0, unknown:0, older:0, driftMs:0};
  const row = replayTrial(scene, 'region-audio', 24);
  row.profile.display = display;
  row.profile.startup = startup(arm);
  return row;
}

test('five alternating audio pairs hold the GPU fixed and withhold stress speed', () => {
  const rows = compareSuite(trial, 'region-audio');
  assert.deepEqual(rows.map(r => r.scene + '-' + r.arm), [
    'A-measured','A-reserve','B-reserve','B-measured','E-measured','E-reserve',
    'C-reserve','C-measured','D-measured','D-reserve'
  ]);
  assert.equal(rows.filter(r => r.fresh === 720).length, 4);
  assert.equal(rows.filter(r => r.duplicate === 1 && r.speedPercent === null).length, 2);
  for (const row of rows) {
    assert.equal(row.stalls.admissions, 300);
    assert.equal(row.provenance.dma.replayed, 100);
    const env = playbackEnv({BENCH_VARIANT:'region-fe', BENCH_RECOVERY:'1'}, row.arm, 'disc', 'save');
    assert.equal(env.BENCH_RECOVERY, undefined);
    assert.equal(env.BENCH_VARIANT, 'region-audio');
    assert.equal(env.BENCH_QUEUE, 'bounded');
    assert.equal(env.BENCH_SPLIT, 'on');
    assert.equal(env.BENCH_AUDIO_START, row.arm);
  }
  assert.throws(() => playbackEnv({}, 'unknown'), /Unknown/);
});

test('reject a substituted arm, missing audio evidence, or a different engine or display policy', () => {
  assert.throws(() => compareSuite(trial), /probes/);
  assert.throws(() => compareSuite(trial, 'unknown'), /Unknown/);
  for (const alter of [
    r => r.variant = 'region-fe', r => r.guest.dispatch = 23, r => r.profile.display.queue.split = 'off',
    r => r.profile.startup.mode = 'measured', r => r.profile.startup.mode = 'serviced',
    r => delete r.profile.startup.provenance, r => delete r.profile.startup.stalls,
    r => delete r.profile.startup.followup, r => r.profile.startup.lateMs = 1000,
    r => r.profile.startup.followup.provenance.dma.fresh--, r => r.profile.startup.followup.fills = 0,
    r => r.profile.startup.provenance.streaming.replayed = -1,
    r => r.profile.startup.stalls.admissions--, r => r.profile.startup.target--,
    r => r.profile.startup.epoch++, r => r.guest.thread.pictures.pending.fields++,
    r => r.preparation.prepared.bytes++, r => r.profile.display.validationScopes = 0
  ]) {
    assert.throws(() => compareSuite((scene, arm) => {
      const row = trial(scene, arm);
      if (scene === 'D' && arm === 'reserve') alter(row);
      return row;
    }, 'region-audio'));
  }
});

test('offline audio checks require exactly the declared campaign and intact evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'playback-audio-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const digests = {};
  const expected = compareSuite((scene, arm) => {
    const file = scene + '-' + arm + '.json';
    const row = trial(scene, arm);
    const bytes = JSON.stringify(row);
    writeFileSync(join(dir, file), bytes);
    digests[file] = createHash('sha256').update(bytes).digest('hex');
    return row;
  }, 'region-audio');
  const write = extra => writeFileSync(join(dir, 'suite.json'),
    JSON.stringify({variant:'region-audio', build:'a'.repeat(64), digests, ...extra}));
  write();
  assert.deepEqual(checkSuite(dir), expected);
  for (const variant of [undefined, null, 'region-fe', 'unknown']) {
    write({variant});
    assert.throws(() => checkSuite(dir));
  }
  write({digests:{...digests, 'A-gpu.json':'f'.repeat(64)}});
  assert.throws(() => checkSuite(dir), /Unexpected playback report/);
  write();
  writeFileSync(join(dir, 'E-measured.json'), '{}');
  assert.throws(() => checkSuite(dir), /report changed/);
});
