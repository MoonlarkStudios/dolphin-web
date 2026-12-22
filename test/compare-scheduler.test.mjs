// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {checkScheduler, schedulerTrials} from './compare-scheduler.mjs';
import {compilerComparison} from './compare-msr.mjs';
import {hostComparison, hostTrials} from './compare-hosts.mjs';
import {checkReplay} from './compare-playback.mjs';
import {checkHosts} from './host-suite.mjs';
import {guestThreads} from './guest-trace.mjs';
import {replayTrial} from './playback-fixture.mjs';
import {checkReturnCampaigns, checkRfi, checkUnmatched, checkXer, checkSuite, playbackEnv} from './playback-suite.mjs';

const schedule = {order:'scheduler', scenes:'ABCDE', affinity:['2-3','2-5']};

test('stress pairs reverse around both cadences with unique report names', () => {
  const rows = schedulerTrials(schedule.affinity);
  assert.equal(rows.length, 16);
  assert.equal(new Set(rows.map(r => r.scene + r.arm + r.suffix)).size, 16);
  const names = rows.map(r => [r.scene, r.arm, r.cpus].join('/'));
  assert.deepEqual(names.slice(0,4), ['D/fe/2-3','D/msr/2-5','D/msr/2-3','D/fe/2-5']);
  assert.deepEqual(names.slice(-4).reverse(), names.slice(0,4));
  assert.deepEqual(names.slice(4,-4), ['A/msr/2-3','A/msr/2-5','B/msr/2-5','B/msr/2-3',
    'E/msr/2-3','E/msr/2-5','C/msr/2-5','C/msr/2-3']);
  schedulerTrials(['0,2', '0,2,4,6']);
  for (const masks of [['1,2','1-4'], ['0-1','1-4'], ['0-2','0-3'], ['0-1','0-99999999'],
    ['1-2', '1,1,2,3'], ['2-1','1-4'], ['1-2','1-3,4'], ['2-3'], ['-a','1-4']])
    assert.throws(() => schedulerTrials(masks));
});

function capture(scene, arm, suffix, cpus) {
  const row = replayTrial(scene, 'region-' + arm, {fe:23, msr:25, xer:26, returns:27, rfi:28, unmatched:29, continue:30}[arm]);
  row.guest.hash = scene.charCodeAt(0);
  if (arm === 'xer') row.preparation.prepared.bytes++;
  if (suffix?.endsWith('-2')) row.preparation.prepared.ms++;
  if (!cpus) return diagnostic(row, arm);
  const marks = [];
  const mark = (name, ts, tid, tts) => marks.push({name:'dolphin.' + name, ts, tid, pid:1, tts});
  const intervals = Array.from({length:1440}, (_,i) => {
    mark('field.' + i, 10000 + i * 16000, 2, i * 10000);
    mark('admit.' + (i + 1) + '.500.1000', 12000 + i * 16000, 3, 0);
    const fresh = scene === 'D' ? i !== 600 : row.guest.newPresents === 1440 || i % 2 === 0;
    return {wall:16, gpuWait:0, sleep:0, picture:{kind:fresh ? 'fresh' : 'duplicate', blocks:1,
      idle:0, copies:+fresh, sameTarget:!fresh, betweenSwaps:+fresh, held:false, behind:1, bytes:0, late:false}};
  });
  mark('field.1440', 10000 + 1440 * 16000, 2, 1440 * 10000);
  row.guest.thread = guestThreads(marks, intervals, 33, {linked:true, direct:true, periodFields:240,
    repeatContext:true, scheduler:() => ({cpusAllowedList:cpus, startBracketMs:50, endBracketMs:51,
      runQueueMinMs:200, runQueueMaxMs:220, otherOffCpuMinMs:8420, otherOffCpuMaxMs:8440, polls:502, pollCpuMs:42,
      voluntaryMin:4, voluntaryMax:8, involuntaryMin:3, involuntaryMax:6})});
  if (arm === 'unmatched') return diagnostic(row, arm);
  if (arm === 'returns') {
    diagnostic(row, arm);
    row.guest.regions.returns = {
      continued:1, notEntry:1, stops:2, guestReturn:1, xer:2, msr:1, budget:2, staticExit:0, unknown:0,
      xerGuard:{soOnly:1, pendingOnly:1, both:0, invalid:0, external:1, decrementer:0, bothInterrupts:0,
        otherPending:0, pendingEE:0},
      rfi:{total:0, userMode:0, sameMsr:0, eeOnly:0, otherMsr:0, translationChange:0, pending:0,
        restoredEE:0, sameTarget:0, otherTarget:0, firstTarget:0, unaligned:0, mappedTarget:0},
      executedRfi:{total:1, userMode:0, pending:0, matched:1, msrMismatch:0, npcMismatch:0}
    };
  }
  return row;
}

test('only matched scheduler reports are accepted and no instrumented run is scored', () => {
  const results = compilerComparison()(capture, schedule);
  assert.equal(results.length, 16);
  assert.ok(results.every(r => r.speedPercent === null && r.offCpuMs === 8640));
  const row = capture('D', 'fe', '', '2-3');
  assert.throws(() => compilerComparison()(() => row, {...schedule, affinity:undefined, order:'forward'}), /probes/);
  for (const changes of [{cpusAllowedList:'2-5'}, {voluntaryMin:9}, {involuntaryMax:NaN},
    {startBracketMs:251}, {otherOffCpuMinMs:-1}, {runQueueMaxMs:221}, {polls:0}, {pollCpuMs:-1}]) {
    const thread = structuredClone(row.guest.thread);
    Object.assign(thread.scheduler, changes);
    assert.throws(() => checkScheduler(thread, '2-3'), /scheduler/);
  }
});

function diagnostic(row, arm) {
  const entry = {sites:0, total:0, top1:0, top8:0, top64:0,
    classes:{mtmsr:0,rfi:0,mftb:0,mffs:0,fpscrWrite:0,spr:0,cache:0,branch:0,load:0,
      store:0,fp:0,integer:0,other:0,unknown:0}};
  const total = arm === 'msr' ? 7 : 1;
  const bucket = {sites:1, total, top1:total, top8:total};
  const exit = {...bucket, top64:total, classes:{...entry.classes,spr:total}};
  row.preparation.mode = 'diagnostic';
  row.speedPercent = null;
  Object.assign(row.guest.regions, {diagnostic:true, totalCycles:110, idleCycles:10, regionCycles:80,
    calls:10, notEntry:1, stops:2, modeRefusals:0, falseHits:0, chainBreaks:0, chained:3,
    chainBudget:0, chainMissing:total, chainRefused:0, le:0, fe0:0, fe1:0, lsqeOff:0,
    transitions:{entry, exit}, boundaries:{mtspr_xer:bucket}});
  if (arm === 'rfi' || arm === 'unmatched')
    row.guest.regions.rfi = {completed:5, slow:3, trapped:1, interpreted:2};
  if (arm === 'unmatched') row.guest.regions.unmatched = {
    continued:1, notEntry:1, stops:2, escaped:1, rfi:5, unknown:0, live:1, verified:1, guardReady:1, ready:1,
    sites:1, top1:1, top8:1, top64:1, direct:1, indirect:0, other:0, unavailable:0, frameMisses:1, depthCap:0
  };
  return row;
}

const xer = {...schedule, variant:'region-xer'};
const diag = {variant:'region-xer', order:'diagnostic', scenes:'D'};

test('XER controls cover all four order positions and reverse the complete stress matrix', () => {
  const trials = schedulerTrials(xer.affinity, 'xer');
  assert.equal(trials.length, 24);
  assert.equal(new Set(trials.map(r => r.scene + r.arm + r.suffix)).size, 24);
  const names = trials.map(r => r.arm + '/' + r.cpus);
  assert.deepEqual(names.slice(0,4), ['msr/2-3','xer/2-3','xer/2-5','msr/2-5']);
  assert.deepEqual(names.slice(-4).reverse(), names.slice(0,4));
  assert.equal(trials.map(r => r.scene).join(''), 'DDDDAAAABBBBEEEECCCCDDDD');
  for (let i = 4; i < 20; i += 4) {
    assert.deepEqual(names.slice(i,i+4).sort(), names.slice(0,4).sort());
    assert.equal(trials[i].cpus, trials[i+1].cpus);
    assert.equal(trials[i+2].cpus, trials[i+3].cpus);
    assert.equal(trials[i].arm, trials[i+3].arm);
  }
  for (let i = 0; i < 4; ++i) assert.equal(new Set([4,8,12,16].map(j => names[i+j])).size, 4);
  assert.throws(() => schedulerTrials(['2-3','3-6'], 'xer'), /nested/);
  assert.throws(() => schedulerTrials(xer.affinity, 'invalid'), /candidate/);
  const env = playbackEnv({BENCH_SCHEDULER:'1', BENCH_DISPLAY:'1'}, 'xer', 'disc', 'state', true);
  assert.equal(env.BENCH_VARIANT, 'region-xer');
  assert.equal(env.BENCH_REGIONS, 'diagnostic');
  assert.equal(env.BENCH_SCHEDULER, undefined);
  assert.equal(env.BENCH_DISPLAY, undefined);
});

test('XER requires matching probes, plans, input traces and complete diagnostics', () => {
  const compare = compilerComparison('region-xer');
  const rows = compare(capture, xer);
  assert.ok(rows.every((r,i) => r.speedPercent === null && r.pass === (i < 20 ? 1 : 2)));
  const counters = compare(capture, diag);
  assert.deepEqual(counters.map(r => r.boundaries.mtspr_xer.total), [7,1]);
  assert.ok(counters.every(r => r.speedPercent === null && r.calls === 10 && r.notEntry === 1 &&
    r.stops === 2 && r.chained === 3 && !('cpuMs' in r)));
  for (const change of [{order:'forward'}, {variant:'region-msr'}, {scenes:'ABCDE'}, {affinity:xer.affinity}])
    assert.throws(() => compare(capture, {...diag, ...change}), /schedule/);
  for (const change of [
    r => delete r.guest.regions.boundaries, r => r.guest.regions.boundaries.mtspr_xer.total++,
    r => r.guest.dispatch = 25, r => r.variant = 'region-msr', r => r.guest.hash++,
    r => r.guest.mask ^= 1 << 27, r => r.preparation.prepared.bytes++, r => r.browser = 'different'
  ]) assert.throws(() => compare((scene, arm) => {
    const row = capture(scene, arm);
    if (arm === 'xer') change(row);
    return row;
  }, diag));
});

function save(t, pass) {
  const dir = mkdtempSync(join(tmpdir(), 'compiler-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const digests = {};
  compilerComparison(pass.variant)((scene, arm, suffix = '', cpus) => {
    const row = capture(scene, arm, suffix, cpus);
    const file = scene + '-' + arm + suffix + '.json';
    const bytes = JSON.stringify(row);
    writeFileSync(join(dir, file), bytes);
    digests[file] = createHash('sha256').update(bytes).digest('hex');
    return row;
  }, pass);
  function update(changes = {}) {
    writeFileSync(join(dir, 'suite.json'), JSON.stringify({...pass, inputs:'1'.repeat(64),
      build:'2'.repeat(64), digests, ...changes}));
  }
  update();
  return {dir, update, digests};
}

test('check-xer rejects incomplete, reversed, relabeled or reused campaigns', t => {
  const run = save(t, xer), counters = save(t, diag);
  const check = () => checkXer(run.dir, counters.dir);
  assert.equal(checkSuite(run.dir).length, 24);
  assert.equal(check().length, 26);
  assert.throws(() => checkXer(run.dir), /scheduler and diagnostic/);
  assert.throws(() => checkXer(counters.dir, run.dir), /campaigns/);
  for (const change of [{variant:'region-msr'}, {inputs:'3'.repeat(64)}, {build:'4'.repeat(64)},
    {digests:{}}, {scenes:'ABCDE'}]) {
    counters.update(change);
    assert.throws(check);
  }
  counters.update();
  run.update({digests:Object.fromEntries(Object.entries(run.digests).reverse())});
  assert.throws(check, /report order/);
  run.update({digests:{...run.digests, 'D-xer-four-2.json':run.digests['D-xer-four-1.json']}});
  assert.throws(check, /Reused scheduler/);
  run.update({affinity:['1-2','1-4']});
  assert.throws(check, /affinity/);
});

test('RFI compares the XER baseline and keeps terminal counters out of timed runs', t => {
  const timing = {...schedule, variant:'region-rfi'};
  const counters = {...diag, variant:'region-rfi'};
  const trials = schedulerTrials(schedule.affinity, 'rfi');
  assert.deepEqual(trials, schedulerTrials(schedule.affinity, 'xer').map(item =>
    ({...item, arm:item.arm === 'msr' ? 'xer' : 'rfi'})));
  const first = save(t, timing), second = save(t, counters);
  const rows = checkRfi(first.dir, second.dir);
  assert.equal(rows.length, 26);
  assert.ok(rows.slice(0,24).every((r,i) => r.variant === 'region-' + trials[i].arm &&
    r.cpuMs > 0 && !('rfi' in r) && r.speedPercent === null));
  assert.deepEqual(rows.slice(24).map(r => r.arm), ['xer','rfi']);
  assert.ok(rows.slice(24).every(r => !('cpuMs' in r) && r.speedPercent === null));
  assert.equal(rows[24].rfi, undefined);
  assert.equal(rows[25].rfi.completed, 5);
  assert.throws(() => checkRfi(first.dir), /RFI scheduler/);
  assert.throws(() => checkXer(first.dir, second.dir), /campaigns/);
  assert.throws(() => checkRfi(second.dir, first.dir), /campaigns/);
  for (const change of [{build:'3'.repeat(64)}, {inputs:'4'.repeat(64)}, {variant:'region-xer'},
    {scenes:'ABCDE'}, {digests:{}}, {affinity:schedule.affinity}]) {
    second.update(change);
    assert.throws(() => checkRfi(first.dir, second.dir));
  }
  const compare = compilerComparison(timing.variant);
  compare(capture, timing);
  for (const change of [
    r => delete r.guest.regions.rfi, r => r.guest.dispatch = 26,
    r => r.guest.regions.rfi.trapped = 3, r => r.guest.hash++, r => r.preparation.prepared.bytes++
  ]) assert.throws(() => compare((scene, arm) => {
    const row = capture(scene, arm);
    if (arm === 'rfi') change(row);
    return row;
  }, counters));
});

const returns = {...schedule, variant:'region-returns'};
const counters = {...returns, order:'diagnostic'};

test('return diagnostics span both affinities with no timing or scheduler scores', () => {
  const timing = schedulerTrials(schedule.affinity, 'returns');
  const diagnostic = schedulerTrials(schedule.affinity, 'returns', true);
  for (const rows of [timing, diagnostic]) {
    assert.equal(rows.map(r => r.scene).join(''), 'DDAABBEECCDD');
    assert.deepEqual(rows.slice(0,2).map(r => r.cpus), rows.slice(-2).reverse().map(r => r.cpus));
    assert.equal(new Set(rows.map(r => r.scene + r.suffix)).size, 12);
  }
  assert.ok(timing.every((r,i) => r.arm === 'xer' && diagnostic[i].arm === 'returns' &&
    r.cpus !== diagnostic[i].cpus && r.pass === diagnostic[i].pass));
  const compare = compilerComparison(returns.variant);
  const times = compare(capture, returns);
  assert.ok(times.every(r => r.speedPercent === null && r.cpuMs > 0 && !('returns' in r)));
  const counts = compare(capture, counters);
  assert.ok(counts.every((r,i) => r.cpusAllowedList === diagnostic[i].cpus && r.returns.xer === 2 &&
    !['cpuMs','wallMs','speedPercent','scheduler','prepareMs'].some(k => k in r)));
  for (const change of [{scenes:'D'}, {order:'forward'}, {affinity:undefined}])
    assert.throws(() => compare(capture, {...counters,...change}), /schedule/);
  for (const mutate of [
    row => delete row.guest.regions.returns, row => row.guest.regions.returns.budget++,
    row => row.guest.dispatch = 26, row => row.guest.hash++,
    row => { row.preparation.prepared.total++; row.preparation.prepared.deferred++; },
    row => row.guest.thread.scheduler.cpusAllowedList = '0-3'
  ]) assert.throws(() => compare((...args) => {
    const row = capture(...args);
    mutate(row);
    return row;
  }, counters));
  assert.throws(() => playbackEnv({}, 'returns', 'disc', 'state'), /diagnostic/);
  assert.equal(playbackEnv({}, 'returns', 'disc', 'state', true).BENCH_VARIANT, 'region-returns');
});

test('check-returns binds both passes to one build, inputs, affinity pair and report sequence', t => {
  const timing = save(t, returns), probe = save(t, counters);
  const check = () => checkReturnCampaigns(timing.dir, probe.dir);
  assert.equal(check().length, 24);
  assert.throws(() => checkReturnCampaigns(timing.dir), /campaigns/);
  assert.throws(() => checkReturnCampaigns(probe.dir, timing.dir), /campaigns/);
  for (const change of [{inputs:'4'.repeat(64)}, {build:'5'.repeat(64)}, {affinity:['0-1','0-3']},
    {variant:'region-xer'}, {scenes:'D'}, {affinity:undefined},
    {digests:Object.fromEntries(Object.entries(probe.digests).reverse())}]) {
    probe.update(change);
    assert.throws(check);
  }
  probe.update({digests:{...probe.digests, 'D-returns-four-2.json':probe.digests['D-returns-four-1.json']}});
  assert.throws(check, /Reused scheduler/);
});

test('return campaigns keep one level of rfi detail across all scenes and masks', () => {
  const zero = {same:0, eeOnly:0, riSetOnly:0, riSetWithEE:0, riCleared:0, other:0, changedBits:0};
  function detailed(...args) {
    const row = capture(...args);
    row.guest.regions.returns.changes = {projected:zero, executed:{...zero,same:1}};
    return row;
  }
  const compare = compilerComparison(returns.variant);
  assert.equal(compare(detailed, counters).length, 12);
  assert.throws(() => compare(capture, counters), /Mixed return/);
});

const unmatched = {...schedule, variant:'region-unmatched'};
const probes = {...unmatched, order:'diagnostic'};

test('unmatched diagnostics keep the RFI timing matrix and reverse affinity for attribution', () => {
  const trials = schedulerTrials(schedule.affinity, 'unmatched');
  const diagnostic = schedulerTrials(schedule.affinity, 'unmatched', true);
  assert.equal(trials.length, 24);
  assert.equal(diagnostic.length, 12);
  assert.deepEqual(trials, schedulerTrials(schedule.affinity, 'rfi'));
  assert.deepEqual(diagnostic, schedulerTrials(schedule.affinity, 'returns', true)
    .map(row => ({...row, arm:'unmatched'})));
  assert.throws(() => playbackEnv({}, 'unmatched', 'disc', 'state'), /diagnostic/);
  assert.equal(playbackEnv({}, 'unmatched', 'disc', 'state', true).BENCH_VARIANT, unmatched.variant);
  const compare = compilerComparison(unmatched.variant);
  for (const change of [{scenes:'D'}, {order:'forward'}, {affinity:undefined}])
    assert.throws(() => compare(capture, {...probes, ...change}), /schedule/);
});

test('unmatched campaigns bind both masks to RFI and omit diagnostic timings', t => {
  const timing = save(t, unmatched), probe = save(t, probes);
  const check = () => checkUnmatched(timing.dir, probe.dir);
  const rows = check();
  const trials = schedulerTrials(schedule.affinity, 'rfi');
  const diagnostic = schedulerTrials(schedule.affinity, 'unmatched', true);
  assert.equal(rows.length, 36);
  assert.ok(rows.slice(0,24).every((r,i) => r.arm === trials[i].arm && r.repeatContext.pairs &&
    r.speedPercent === null && r.cpuMs > 0 && !('unmatched' in r) && !('rfi' in r)));
  assert.ok(rows.slice(24).every((r,i) => r.cpusAllowedList === diagnostic[i].cpus &&
    r.arm === 'unmatched' && r.unmatched.escaped === 1 && r.rfi.completed === r.unmatched.rfi &&
    !['cpuMs','wallMs','speedPercent','scheduler','prepareMs','repeatContext','pictures'].some(k => k in r)));
  assert.throws(() => checkUnmatched(timing.dir));
  assert.throws(() => checkUnmatched(probe.dir, timing.dir));
  for (const change of [{build:'3'.repeat(64)}, {inputs:'4'.repeat(64)}, {affinity:['0-1','0-3']},
    {variant:'region-returns'}, {scenes:'D'}, {digests:Object.fromEntries(Object.entries(probe.digests).reverse())}]) {
    probe.update(change);
    assert.throws(check);
  }
});

test('unmatched campaigns reject missing or stale picture pairs in every arm', () => {
  for (const target of ['xer','rfi','unmatched']) {
    const pass = target === 'unmatched' ? probes : unmatched;
    for (const mutate of [r => delete r.pairs, r => r.pairs.periodDuplicates[0]++]) {
      const compare = compilerComparison(unmatched.variant);
      assert.throws(() => compare((...args) => {
        const row = capture(...args);
        if (args[1] === target) mutate(row.guest.thread.repeatContext);
        return row;
      }, pass), /repeat context/);
    }
  }
  const archived = {...schedule, variant:'region-rfi'};
  assert.equal(compilerComparison(archived.variant)((...args) => {
    const row = capture(...args);
    delete row.guest.thread.repeatContext.pairs;
    return row;
  }, archived).length, 24);
});

test('unmatched plan shape and byte counts follow RFI even where the XER plan differs', () => {
  function changedPlan(...args) {
    const row = capture(...args);
    if (args[1] !== 'rfi') {
      ++row.preparation.prepared.total;
      ++row.preparation.prepared.deferred;
    }
    return row;
  }
  const compare = compilerComparison(unmatched.variant);
  compare(changedPlan, unmatched);
  assert.throws(() => compare(changedPlan, probes), /plan/);
  assert.throws(() => compare((...args) => {
    const row = capture(...args);
    ++row.preparation.prepared.bytes;
    return row;
  }, probes), /plan/);
  assert.equal(compare(capture, probes).length, 12);
  for (const change of [r => delete r.regions.unmatched, r => delete r.regions.rfi,
    r => r.regions.unmatched.rfi++, r => {r.dispatch = 28;}]) {
    assert.throws(() => compare((...args) => {
      const row = capture(...args);
      change(row.guest);
      return row;
    }, probes));
  }
});

test('continuation diagnostics survive replay validation with both counters required', () => {
  const row = capture('D','continue','','2-3');
  diagnostic(row, 'rfi');
  row.guest.regions.continuation = {initial:9, fragments:9, fragmentNotEntry:1,
    escaped:2, resumed:1, escapedAgain:0, notEntry:0, slowChains:1};
  checkReplay(row, row, 'stress', row.variant, 'diagnostic');
  delete row.guest.regions.continuation;
  assert.throws(() => checkReplay(row, row, 'stress', row.variant, 'diagnostic'), /continuation/);
});

function hostRow({scene, arm, target, suffix, cpus}) {
  const row = capture(scene, arm, suffix, cpus);
  row.target = target;
  row.profile.presentation = {new:100, older:0, newHz:50};
  row.profile.continuity = {source:target === 'direct' ? 'worklet' : 'openal', driftMs:0,
    warmup:{seconds:5, buffers:1860, nonSilent:80, uncoveredMs:42, gapsOver1Ms:2, worstGapMs:22},
    gameplay:{seconds:row.guest.wallMs/1000, buffers:Math.ceil(row.guest.wallMs * .375), nonSilent:90,
      uncoveredMs:0, gapsOver1Ms:0, worstGapMs:0}};
  Object.assign(row.guest, {slowFields:0, fieldP99Ms:20});
  if (target === 'emulatorjs-worker') {
    row.profile.nativeProfileBeforeLoad = true;
    delete row.guest.thread.admission;
    delete row.guest.thread.repeatContext;
    row.profile.run = {calls:42, workerCalls:42};
    row.profile.audio = {buffers:50, nonSilent:42, seconds:31, gapsOver1Ms:2, uncoveredMs:4, worstGapMs:3};
  }
  return row;
}

test('host trials retain both masks and compilers, reverse the stress order and pin the same work', () => {
  const trials = hostTrials(schedule.affinity);
  const sequence = trials.map(({target, arm, cpus}) => target + arm + cpus);
  assert.equal(trials.length, 48);
  assert.equal(new Set(trials.map(r => r.file)).size, 48);
  assert.equal(new Set(sequence.slice(0,8)).size, 8);
  assert.deepEqual(sequence.slice(-8).reverse(), sequence.slice(0,8));
  const compare = hostComparison();
  compare(trials[0], hostRow(trials[0]));
  for (const corrupt of [row => row.profile.run.workerCalls--, row => row.profile.audio.nonSilent = 0,
    row => delete row.profile.nativeProfileBeforeLoad,
    row => row.guest.thread.scheduler.cpusAllowedList = '2-5', row => row.guest.hash++,
    row => row.preparation.prepared.bytes++, row => row.guest.dispatch++,
    row => row.target = 'direct', row => row.guest.thread.pictures.fresh.fields--]) {
    const sample = hostRow(trials[1]);
    corrupt(sample);
    assert.throws(() => compare(trials[1], sample));
  }
});

test('public pair execution evidence is diagnostic only, with either FIFO setting', () => {
  const trial = {...hostTrials(schedule.affinity).find(t =>
    t.target === 'emulatorjs-worker' && t.arm === 'continue'), refill:'normal'};
  for (const mode of ['control','timing']) {
    const row = hostRow(trial);
    row.profile.continuity.refill = {policy:'normal', boosts:0, resetMs:20, firstMs:0,
      startupGapMs:20, leadP50Ms:30, leadP95Ms:40};
    Object.assign(row.preparation.prepared,{publicPair:{mode:'hits'},gather:{mode}});
    Object.assign(row,{rustPairCalls:[10,3,0,1],rustHits:14,speedPercent:null});
    const verify = value => hostComparison()(trial,value,{rustHits:true});
    assert.equal(verify(row),undefined);
    assert.throws(() => hostComparison()(trial,row),/separate evidence/);
    for (const corrupt of [
      r => r.rustHits++,r => r.rustPairCalls[0]--,r => r.rustLoads = [],
      r => r.preparation.prepared.gather.mode = 'probe',
      r => r.preparation.prepared.publicPair.mode = 'timing'
    ]) {
      const sample = structuredClone(row);
      corrupt(sample);
      assert.throws(() => verify(sample),/separate evidence/);
    }
    delete row.rustHits;
    delete row.rustPairCalls;
    assert.throws(() => hostComparison()(trial,row),/separate evidence/);
  }
});

test('timed worker comparisons reject scheduler tracing even on a valid refill report', () => {
  const trial = {...hostTrials(schedule.affinity).find(t => t.target === 'emulatorjs-worker'), refill:'normal'};
  const row = hostRow(trial);
  row.profile.continuity.refill = {policy:'normal', boosts:0, resetMs:20, firstMs:0,
    startupGapMs:20, leadP50Ms:30, leadP95Ms:40};
  hostComparison()(trial, row);
  row.profile.continuity.refill.trace = {};
  assert.throws(() => hostComparison()(trial, row), /refill trace/);
});

test('host comparisons require aligned gameplay audio and exclude interrupt probes', () => {
  for (const trial of hostTrials(schedule.affinity).slice(0,2)) {
    const row = hostRow(trial);
    assert.deepEqual(hostComparison()(trial, row).continuity, row.profile.continuity);
    for (const corrupt of [
      r => delete r.profile.continuity, r => r.profile.continuity.gameplay.seconds++,
      r => r.profile.continuity.gameplay.nonSilent = 0, r => r.profile.continuity.warmup = null,
      r => r.profile.continuity.source = trial.target === 'direct' ? 'openal' : 'worklet',
      r => r.guest.thread.vi = {}, r => r.guest.thread.deadline = {}
    ]) {
      const sample = structuredClone(row);
      corrupt(sample);
      assert.throws(() => hostComparison()(trial, sample));
    }
  }
});

test('the offline host check rejects reordered, missing and changed captures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paired-hosts-'));
  try {
    const reports = hostTrials(schedule.affinity).map((trial, i) => {
      const data = JSON.stringify({...hostRow(trial), bootMs:i});
      writeFileSync(join(dir, trial.file), data);
      return [trial.file, createHash('sha256').update(data).digest('hex')];
    });
    const save = rows => writeFileSync(join(dir, 'suite.json'), JSON.stringify({reports:rows,
      affinity:schedule.affinity, build:'f'.repeat(64), inputs:'a'.repeat(64)}));
    save(reports.slice(1));
    assert.throws(() => checkHosts(dir), /Missing/);
    save(reports.toReversed());
    assert.throws(() => checkHosts(dir), /order/);
    save(reports);
    assert.equal(checkHosts(dir).length, 48);
    writeFileSync(join(dir, reports[0][0]), '{}');
    assert.throws(() => checkHosts(dir), /changed/);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
