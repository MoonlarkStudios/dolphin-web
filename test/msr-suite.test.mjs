// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {compilerComparison} from './compare-msr.mjs';
import {replayTrial} from './playback-fixture.mjs';
import {checkMsr, checkSuite, playbackEnv} from './playback-suite.mjs';

const forward = {order:'forward', scenes:'ABCDE'};
const reverse = {order:'reverse', scenes:'ABCDE'};
const diagnostic = {order:'diagnostic', scenes:'D'};

function trial(scene, arm) {
  const candidate = arm === 'msr';
  const row = replayTrial(scene, candidate ? 'region-msr' : 'region-fe', candidate ? 25 : 23);
  row.guest.hash = scene.charCodeAt(0); // distinct controller traces even for equal cadences
  if (candidate) row.preparation.prepared.bytes++; // plans can differ between compilers
  return row;
}

function stats(scene, arm) {
  const row = trial(scene, arm);
  const entry = {sites:0, total:0, top1:0, top8:0, top64:0,
    classes:{mtmsr:0,rfi:0,mftb:0,mffs:0,fpscrWrite:0,spr:0,cache:0,branch:0,load:0,
      store:0,fp:0,integer:0,other:0,unknown:0}};
  const exit = {sites:1, total:7, top1:7, top8:7, top64:7, classes:{...entry.classes,mtmsr:7}};
  row.preparation.mode = 'diagnostic';
  row.speedPercent = null;
  Object.assign(row.guest.regions, {diagnostic:true, totalCycles:110, idleCycles:10, regionCycles:80,
    calls:10, notEntry:0, stops:0, modeRefusals:0, falseHits:0, chainBreaks:0, chained:3,
    chainBudget:0, chainMissing:7, chainRefused:0, le:0, fe0:0, fe1:0, lsqeOff:0, transitions:{entry, exit}});
  return row;
}

test('both passes isolate the compiler, reverse all pairs and never score stress or diagnostics', () => {
  const compare = compilerComparison();
  const a = compare(trial, forward), b = compare(trial, reverse);
  assert.deepEqual(a.map(r => r.scene + '-' + r.arm), ['A-fe','A-msr','B-msr','B-fe','E-fe','E-msr',
    'C-msr','C-fe','D-fe','D-msr']);
  assert.equal(b.length, 10);
  for (const [i, row] of a.entries()) {
    assert.equal(b[i].scene, row.scene);
    assert.notEqual(b[i].variant, row.variant);
    assert.equal(row.speedPercent, row.scene === 'D' ? null : 100);
    assert.equal(row.cpuMs, 60);
    const env = playbackEnv({BENCH_AUDIO_START:'reserve',BENCH_DISPLAY:'1',BENCH_QUEUE:'observe'},
      row.arm, 'disc', 'state');
    assert.equal(env.BENCH_VARIANT, row.variant);
    for (const key of ['BENCH_DISPLAY','BENCH_AUDIO_START','BENCH_QUEUE']) assert.ok(!(key in env));
    assert.equal(playbackEnv({}, row.arm, 'disc', 'save', true).BENCH_REGIONS, 'diagnostic');
  }
  const rows = compare(stats, {...diagnostic, scenes:'ABCDE'});
  assert.equal(rows.length, 10);
  assert.ok(rows.every(r => r.speedPercent === null && !('cpuMs' in r) && !('wallMs' in r) &&
    r.nonIdleRegionPercent === 80 && r.transitions.exit.classes.mtmsr === 7));
});

test('reject probe, cadence, clock, input, CPU trace, and same-compiler plan mismatches across passes', () => {
  for (const change of [
    r => r.variant = 'region-audio', r => r.guest.dispatch = 23, r => r.guest.mask ^= 1 << 27,
    r => r.guest.warmup--, r => r.guest.hash++, r => r.guest.fused = 0, r => r.guest.polls--,
    r => r.guest.periods.pop(), r => r.guest.periods[0].ticks--, r => r.guest.periods[0].newPresents--,
    r => r.guest.thread.all.cpuMs++, r => r.guest.thread.periods[0].all.fields--, r => r.guest.wallMs = 0,
    r => r.profile.display = {}, r => r.profile.startup = {}, r => r.preparation.prepared.bytes++,
    r => r.browser = 'substitute'
  ]) {
    const compare = compilerComparison();
    compare(trial, forward);
    assert.throws(() => compare((scene, arm) => {
      const row = trial(scene, arm);
      if (scene === 'E' && arm === 'msr') change(row);
      return row;
    }, reverse));
  }
  assert.throws(() => compilerComparison()(trial, {...forward, scenes:'D'}), /schedule/);
  assert.throws(() => compilerComparison()((scene, arm) => {
    const row = stats(scene, arm);
    if (arm === 'fe') delete row.guest.regions.transitions;
    return row;
  }, diagnostic), /probes/);
});

test('offline comparison requires complete ordered passes with identical builds and inputs', t => {
  function save(schedule, sample = trial) {
    const dir = mkdtempSync(join(tmpdir(), 'msr-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const digests = {};
    compilerComparison()((scene, arm) => {
      const row = sample(scene, arm), file = scene + '-' + arm + '.json';
      const bytes = JSON.stringify(row);
      writeFileSync(join(dir, file), bytes);
      digests[file] = createHash('sha256').update(bytes).digest('hex');
      return row;
    }, schedule);
    function manifest(changes = {}) {
      writeFileSync(join(dir,'suite.json'), JSON.stringify({...schedule, variant:'region-msr',
        inputs:'1'.repeat(64), build:'2'.repeat(64), digests, ...changes}));
    }
    manifest();
    return {dir, manifest};
  }
  function repeated(scene, arm) {
    const row = trial(scene, arm);
    row.preparation.prepared.ms++;
    return row;
  }
  const a = save(forward), b = save(reverse, repeated), d = save(diagnostic, stats);
  assert.equal(checkSuite(d.dir).length, 2);
  assert.equal(checkMsr(a.dir, b.dir).length, 20);
  assert.equal(checkMsr(a.dir, b.dir, d.dir).length, 22);
  assert.throws(() => checkMsr(b.dir, a.dir));
  assert.throws(() => checkMsr(a.dir, b.dir, a.dir));
  const relabeled = save(forward, repeated);
  relabeled.manifest({order:'reverse'});
  assert.throws(() => checkMsr(a.dir, relabeled.dir), /report order/);
  const reused = save(reverse, (scene, arm) =>
    scene === 'D' && arm === 'msr' ? trial(scene, arm) : repeated(scene, arm));
  assert.throws(() => checkMsr(a.dir, reused.dir), /Reused compiler report/);
  for (const change of [{build:'0'.repeat(64)}, {inputs:'3'.repeat(64)}, {extra:true},
    {order:'forward'}, {variant:'region-fe'}, {scenes:'D'}, {digests:{}}]) {
    b.manifest(change);
    assert.throws(() => checkMsr(a.dir, b.dir));
  }
  b.manifest();
  writeFileSync(join(d.dir, 'D-fe.json'),'{}');
  assert.throws(() => checkMsr(a.dir, b.dir, d.dir), /report changed/);
});
