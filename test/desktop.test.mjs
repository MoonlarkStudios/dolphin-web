import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fixture} from './build-fixture.mjs';
import {browserPlayer, checkPictures, compareMatched, comparePlayers, compareSync, compareTimers, desktopMetrics,
  directTarget, matchedTargets, players} from './desktop/metrics.mjs';
import {parseSyncBudget} from './sync-budget.mjs';

test('desktop build verification binds the executable, probe and exact system data', t => {
  const cwd = fixture(t);
  const scripts = join(cwd, 'test/desktop');
  cpSync('test/desktop', scripts, {recursive:true});
  cpSync('scripts/runtime.json', join(cwd, 'scripts/runtime.json'));
  const replay = join(cwd, 'test/guest-replay.h');
  cpSync('test/guest-replay.h', replay);
  const out = join(cwd, 'emulatorjs-build/desktop');
  const runtime = join(out, 'runtime');
  mkdirSync(join(runtime, 'Sys'), {recursive:true});
  const exe = join(runtime, 'dolphin-emu-nogui');
  writeFileSync(exe, 'native');
  const check = () => spawnSync('python3', ['-B', 'test/desktop/build.py', '--verify'], {cwd});
  assert.match(check().stderr.toString(), /Missing or stale/);
  execFileSync('python3', ['-B', '-c', [
    'import sys, json',
    'sys.path.insert(0, "test/desktop")',
    'from build import OUT, fingerprint',
    '(OUT / "digests.json").write_text(json.dumps(fingerprint(OUT / "runtime")))'
  ].join('\n')], {cwd});
  assert.equal(check().status, 0);
  writeFileSync(exe, 'changed');
  assert.match(check().stderr.toString(), /Missing or stale/);
  writeFileSync(exe, 'native');
  const stale = join(runtime, 'Sys', 'extra.ini');
  writeFileSync(stale, 'stale');
  assert.match(check().stderr.toString(), /Missing or stale/);
  unlinkSync(stale);
  assert.equal(check().status, 0);
  writeFileSync(replay, 'different probe');
  assert.match(check().stderr.toString(), /Missing or stale/);
  cpSync('test/guest-replay.h', replay);
  assert.equal(check().status, 0);
  writeFileSync(join(cwd, 'scripts/runtime.json'), JSON.stringify({dolphinRevision:'new'}));
  assert.match(check().stderr.toString(), /Missing or stale/);
});

function capture(unlimited = true) {
  const timeline = Array.from({length:1441}, (_, i) => 100 + i * 2);
  return {
    fields:1440, warmup:300, cpu:'JIT64', renderer:'Vulkan', frequency:486000000,
    speed:unlimited ? 0 : 1, syncOnIdle:unlimited, fused:1, dualCore:true, adapter:'Hardware GPU',
    polls:3480, hash:42, timeline,
    samples:Array.from({length:7}, (_, i) => ({
      wall:timeline[240 * i], ticks:1000000 + 1945944000 * i, cpu:50 + 300 * i,
      presents:301 + 240 * i, newPresents:300 + 240 * i
    }))
  };
}

const line = data => '[desktop-profile]' + JSON.stringify(data) + '\n';

test('native replay measures guest time independently of desktop CPU and presentation', () => {
  const row = desktopMetrics('boot\n' + line(capture()), true);
  assert.equal(row.guest.guestSeconds, 24.024);
  assert.equal(row.guest.wallMs, 2880);
  assert.equal(row.guest.cpuMs, 1800);
  assert.equal(row.guest.fieldP99Ms, 2);
  assert.equal(row.guest.slowFields, 0);
  assert.equal(row.guest.newPresents, 1440);
  assert.ok(Math.abs(row.speedPercent - 834.16667) < .0001);
});

test('reject missing or repeated loads, invalid settings, counter resets and stalled graphics', () => {
  assert.throws(() => desktopMetrics('boot failed', true), /single successful/);
  assert.throws(() => desktopMetrics(line(capture()).repeat(2), true), /single successful/);
  for (const change of [
    {cpu:'Cached Interpreter'}, {renderer:'Null'}, {adapter:'llvmpipe'}, {speed:1},
    {syncOnIdle:false}, {frequency:1}, {dualCore:false}, {fused:2}
  ]) assert.throws(() => desktopMetrics(line({...capture(), ...change}), true), /configuration/);
  for (const edit of [
    d => d.timeline.pop(), d => { d.timeline[200] = d.timeline[199]; },
    d => d.samples.pop(), d => { d.samples[1].wall++; }, d => { d.samples[3].ticks = 0; },
    d => { d.samples[3].cpu = 1; }, d => { d.samples[4].newPresents = d.samples[3].newPresents; },
    d => { d.samples[4].presents--; }
  ]) {
    const data = capture();
    edit(data);
    assert.throws(() => desktopMetrics(line(data), true), /desktop/);
  }
});

test('paired replays require matching inputs, clock spans, arithmetic, speed and fresh pictures', () => {
  const native = desktopMetrics(line(capture()), true);
  const browser = {...structuredClone(native), target:'webgpu'};
  browser.guest.dispatch = 0;
  comparePlayers([browser, native], true);
  const boundary = structuredClone(browser);
  boundary.guest.periods[1].newPresents = 239;
  boundary.guest.periods[2].newPresents = 241;
  comparePlayers([native, boundary], true);
  assert.throws(() => comparePlayers([browser, browser], true), /target/);
  for (const edit of [
    g => g.polls++, g => g.hash++, g => { g.fused = 0; }, g => { g.speed = 1; },
    g => { g.periods[0].ticks += 81001; }, g => { g.periods[3].newPresents = 238; }
  ]) {
    const other = structuredClone(browser);
    edit(other.guest);
    assert.throws(() => comparePlayers([native, other], true));
  }
  const paced = desktopMetrics(line(capture(false)), false);
  const standalone = {...paced, target:'webgpu', guest:{...paced.guest, dispatch:0}};
  const linked = {...paced, target:'emulatorjs-worker', guest:{...paced.guest, speed:0, dispatch:0}};
  comparePlayers([paced, standalone, linked], false);
  const direct = {...linked, target:'direct'};
  comparePlayers([paced, standalone, linked, direct], false, {direct:true});
  assert.throws(() => comparePlayers([paced, standalone, linked], false, {direct:true}), /target/);
  assert.throws(() => players(true, [], true), /pacing/);
  assert.throws(() => comparePlayers([paced, standalone, linked, {...direct, guest:standalone.guest}],
    false, {direct:true}), /playback/);
  assert.throws(() => comparePlayers([paced, standalone], false), /target/);
  assert.throws(() => comparePlayers([native, browser, linked], true), /target/);
  const partial = structuredClone(linked);
  partial.guest.periods[5].newPresents = 120;
  assert.throws(() => comparePlayers([paced, standalone, partial], false), /fresh pictures/);
  partial.guest.periods[5].newPresents = 215;
  assert.throws(() => comparePlayers([paced, standalone, partial], false), /fresh pictures/);
  partial.guest.periods[5].newPresents = 216;
  comparePlayers([paced, standalone, partial], false);
});

test('reject an incomplete native interval immediately and retain the paired picture check', () => {
  const desktop = desktopMetrics(line(capture(false)), false);
  const direct = {...structuredClone(desktop), target:'direct'};
  desktop.guest.periods[2].newPresents = 238;
  assert.throws(() => checkPictures(desktop, false), /desktop in period 3 \(238 of 240, reference 240, tolerance 1\)/);
  desktop.guest.periods[2].newPresents = 241;
  direct.guest.periods[2].newPresents = 216;
  checkPictures(desktop, false);
  checkPictures(direct, false);
  assert.throws(() => checkPictures(direct, false, desktop), /direct in period 3 .*reference 241, tolerance 24/);
});

test('timer and sync comparisons select at most one direct compiler variant', () => {
  const target = directTarget(['both']);
  assert.equal(target, 'direct-both');
  assert.equal(directTarget([]), 'direct');
  assert.throws(() => directTarget(['fast']), /compiler/);
  assert.throws(() => directTarget(['block', 'exit']), /compiler/);
});

test('timer pairs change only the deadline policy and require two complete traces', () => {
  const target = directTarget(['both']);
  const native = desktopMetrics(line(capture(false)), false);
  const run = recovery => ({target, guest:{...native.guest, dispatch:10, recovery, speed:0,
    thread:{all:{}, admission:{turns:1440}}}});
  const rows = [run(false), run(true)];
  compareTimers(rows, target, false);
  compareTimers([...rows].reverse(), target, true);
  assert.throws(() => compareTimers(rows, target, true), /Mismatched/);
  assert.throws(() => compareTimers(rows.slice(1), target, true), /two timer/);
  for (const change of [{dispatch:8}, {recovery:false}, {recovery:undefined}, {speed:1}, {thread:{}},
    {thread:{all:{cpuProfile:{}}, admission:{}}}, {hash:111}]) {
    const pair = structuredClone(rows);
    Object.assign(pair[1].guest, change);
    assert.throws(() => compareTimers(pair, target, false), /Mismatched|controller/);
  }
});

test('sync budgets must be positive canonical microsecond counts within the probe limit', () => {
  for (const value of [1, 25, 1000, 1500]) assert.equal(parseSyncBudget(String(value)), value);
  for (const invalid of [undefined, 1, '', '0', '-1', '1.1', '0100', '2e1', '+2', ' 25', '25\n', '1501'])
    assert.throws(() => parseSyncBudget(invalid), /budget/);
});

function syncRows() {
  return ['off','full','bounded'].map(policy => {
    const row = desktopMetrics(line(capture(false)), false);
    return {...row, target:'direct-both', variant:'both', browser:'145', holdA:true,
      ...(policy === 'full' && {control:'sync-idle'}),
      guest:{...row.guest, dispatch:10, mask:42, speed:0, recovery:false,
        syncOnIdle:policy === 'full', syncBudgetUs:policy === 'bounded' ? 750 : 0,
        thread:{admission:{}, all:{}, pictures:{}}}};
  });
}

test('matched join policies verify each treatment and compare preparation across engines', () => {
  const names = ['join', 'entry'].flatMap(name => [name + '-idle', name + '-track', name + '-lookup', name]);
  const rows = matchedTargets(names).map((target, index) => {
    const i = index % 4;
    const {candidate, mode, joinPolicy} = browserPlayer(target);
    assert.equal(candidate, index < 4 ? 'join' : 'entry');
    assert.equal(mode, index < 4 ? 18 : 19);
    assert.equal(joinPolicy, ['idle', 'track', 'lookup', undefined][i]);
    const row = syncRows()[1];
    row.target = target;
    row.variant = candidate;
    row.guest.dispatch = mode;
    row.guest.thread.pictures.fresh = {fields:1440};
    row.guest.blocks = 100;
    row.guest.join = {policy:3 - i, installed:5, rejected:0, bytes:1024, skipped:3, compileMs:2 + i,
      captured:8192 + i, denied:0, missing:0, untracked:0, warmAttempts:7, helpers:i ? 2 : 0,
      bypassed:i === 2 ? 15 : 0, attempts:i === 3 ? 10 : 0, full:i === 3 ? 10 : 0,
      inside:i === 3 ? 30 : 0, stops:0, halts:0, barriers:0};
    return row;
  });
  compareMatched(rows, names, false);
  compareMatched([...rows].reverse(), names, true);
  for (const change of [{policy:2}, {bytes:1023}, {installed:4}, {rejected:1}, {skipped:2},
    {attempts:1}, {bypassed:0}]) {
    const copy = structuredClone(rows);
    Object.assign(copy[2].guest.join, change);
    assert.throws(() => compareMatched(copy, names, false), /join/);
  }
  const different = structuredClone(rows);
  for (const row of different.slice(4)) ++row.guest.join.bytes;
  assert.throws(() => compareMatched(different, names, false), /prepared/);
  for (const invalid of [['join-track', 'join-track'], ['join', 'join-execute'], ['join', 'join-no'],
    ['entry-idle', 'entry-idle'], ['entry', 'entry-execute'], ['join', 'entry-no']])
    assert.throws(() => matchedTargets(invalid), /direct variants/);
  for (const alias of ['join-track', 'entry-track']) {
    assert.throws(() => players(false, [alias], true), /variants/);
    assert.throws(() => directTarget([alias]), /compiler variant/);
  }
});

test('matched comparisons require distinct trials, full sync and complete picture traces', () => {
  const names = ['both', 'lookup'];
  assert.deepEqual(matchedTargets(names), ['direct-both', 'direct-lookup']);
  for (const invalid of [[], ['both'], ['both', 'both'], ['both', 'fp'], ['both', 'census']])
    assert.throws(() => matchedTargets(invalid), /direct variants/);
  assert.throws(() => directTarget(['census']), /compiler variant/);
  assert.throws(() => players(false, ['census'], true), /variants/);
  const rows = names.map(name => {
    const row = syncRows()[1];
    row.target = 'direct-' + name;
    row.variant = name;
    row.guest.dispatch = name === 'both' ? 10 : 12;
    row.guest.thread.pictures.fresh = {fields:1440};
    return row;
  });
  // A presentation completion may straddle an adjacent period.
  rows[1].guest.periods[0].newPresents--;
  rows[1].guest.periods[1].newPresents++;
  compareMatched(rows, names, false);
  compareMatched([...rows].reverse(), names, true);
  assert.throws(() => compareMatched(rows.slice(1), names, false), /Incomplete/);
  assert.throws(() => compareMatched(rows, names, true), /sync policy/);
  for (const edit of [
    g => g.newPresents--, g => g.thread.pictures.fresh.fields--, g => g.periods[0].newPresents--,
    g => g.periods.forEach((p, i) => {p.newPresents = i < 3 ? 239 : 241;}),
    g => g.periods[5].newPresents--,
    g => {g.syncOnIdle = false;}, g => g.dispatch--, g => g.hash++, g => g.mask++,
    g => {g.thread.all.cpuProfile = {};}, g => {g.recovery = true;}
  ]) {
    const copy = structuredClone(rows);
    edit(copy[1].guest);
    assert.throws(() => compareMatched(copy, names, false), /fresh picture|sync policy|controller/);
  }
});

test('sync experiments retain missed picture intervals while suppressing ineligible speeds', () => {
  const rows = syncRows();
  rows[0].guest.periods[1].newPresents = 215;
  rows[1].guest.periods[1].newPresents = 216;
  const forward = compareSync(rows, 'direct-both', false, 750);
  const reverse = compareSync([...rows].reverse(), 'direct-both', true, 750);
  assert.deepEqual(reverse, [...forward].reverse());
  assert.deepEqual(forward.map(r => r.sync), ['off','full','bounded']);
  assert.equal(forward[0].speedPercent, null);
  assert.equal(forward[0].guest.periods[1].newPresents, 215);
  assert.throws(() => checkPictures(rows[0], false), {message:forward[0].pictureError});
  for (const row of forward.slice(1)) {
    assert.equal(row.pictureError, null);
    assert.equal(row.speedPercent, rows[0].speedPercent);
  }
  rows[0].guest.periods[4].newPresents = undefined;
  assert.throws(() => compareSync(rows, 'direct-both', false, 750), /Invalid fresh pictures/);
});

test('sync comparisons reject wrong order, settings and mismatched input even after a picture failure', () => {
  const rows = syncRows();
  rows[0].guest.periods[0].newPresents = 170;
  assert.throws(() => compareSync(rows.slice(1), 'direct-both', false, 750), /three/);
  assert.throws(() => compareSync(rows, 'direct-both', true, 750), /sync policy/);
  assert.throws(() => compareSync(rows, 'direct-both', false, 1000), /sync policy/);
  for (const edit of [
    r => {r.target = 'direct';}, r => {r.variant = 'block';}, r => {r.browser = 'other';},
    r => {r.control = 'sync-idle';}, r => {r.holdA = false;}, r => {r.guest.dispatch = 9;},
    r => {r.guest.speed = 1;}, r => {r.guest.recovery = true;}, r => {r.guest.syncOnIdle = true;},
    r => {r.guest.thread.all.cpuProfile = {};}, r => delete r.guest.thread.pictures,
    r => delete r.guest.thread.admission, r => delete r.guest.syncBudgetUs, r => r.guest.mask++,
    r => r.guest.hash++, r => r.guest.periods[0].ticks += 81001, r => {r.guest.fused = 0;}
  ]) {
    const copy = structuredClone(rows);
    edit(copy[2]);
    assert.throws(() => compareSync(copy, 'direct-both', false, 750), /sync policy|controller|clock|arithmetic/);
  }
});

test('direct dispatch comparisons require every requested build with its own reported mode', () => {
  const variants = ['block', 'exit', 'both'];
  const targets = ['desktop', 'webgpu', 'emulatorjs-worker', 'direct', 'direct-block', 'direct-exit', 'direct-both'];
  assert.deepEqual(players(false, variants, true), targets);
  assert.throws(() => players(false, variants), /distinct/);
  assert.throws(() => players(false, ['both', 'both'], true), /distinct/);
  assert.throws(() => players(true, variants, true), /pacing/);
  const desktop = desktopMetrics(line(capture(false)), false);
  const browser = (target, dispatch) => ({target, guest:{...desktop.guest, dispatch, speed:target === 'webgpu' ? 1 : 0}});
  const both = browser('direct-both', 10);
  const rows = [desktop, browser('webgpu', 0), browser('emulatorjs-worker', 0), browser('direct', 0),
    browser('direct-block', 8), browser('direct-exit', 9), both];
  assert.deepEqual(browserPlayer(both.target), {player:'direct', candidate:'both', mode:10});
  const compare = results => comparePlayers(results, false, {direct:true, variants});
  compare(rows);
  compare([...rows].reverse());
  assert.throws(() => compare(rows.slice(1)), /target/);
  assert.throws(() => compare([...rows.slice(0, -1), rows[4]]), /target/);
  both.guest.speed = 1;
  assert.throws(() => compare(rows), /playback/);
  both.guest.speed = 0;
  for (const wrong of [0, 1, 3, 8, 9]) {
    both.guest.dispatch = wrong;
    assert.throws(() => compare(rows), /binary/);
  }
  both.guest.dispatch = 10;
  const sampled = () => comparePlayers(rows, false, {direct:true, variants, sampleCpu:true});
  for (const row of rows.slice(1, -1)) row.guest.thread = {all:{cpuProfile:{samples:1}}};
  assert.throws(sampled, /sampling/);
  both.guest.thread = {all:{cpuProfile:{samples:1}}};
  sampled();
  assert.throws(() => compare(rows), /sampling/);
});

test('fast comparisons require distinct interpreters, matching CPU sampling and full picture cadence', () => {
  const desktop = desktopMetrics(line(capture()), true);
  const baseline = {target:'webgpu', guest:{...desktop.guest, dispatch:0}};
  const fast = {target:'webgpu-fast', guest:{...structuredClone(desktop.guest), dispatch:3}};
  const results = [fast, baseline, desktop];
  const variants = ['fast'];
  const compare = (sampleCpu = false) => comparePlayers(results, true, {variants, sampleCpu});
  compare();
  assert.throws(() => comparePlayers(results, true), /target/);
  assert.throws(() => comparePlayers([desktop, baseline], true, {variants}), /target/);
  fast.guest.dispatch = 0;
  assert.throws(() => compare(), /binary/);
  fast.guest.dispatch = 3;
  fast.guest.thread = {all:{cpuProfile:{samples:42}}};
  assert.throws(() => compare(), /sampling/);
  assert.throws(() => compare(true), /sampling/);
  baseline.guest.thread = fast.guest.thread;
  compare(true);
  fast.guest.periods[0].newPresents = 238;
  assert.throws(() => compare(true), /fresh pictures/);
});

test('codegen comparisons validate every variant and reject swapped or duplicate binaries', () => {
  const variants = ['swap', 'fp', 'guard'];
  assert.deepEqual(players(false, variants),
    ['desktop', 'webgpu', 'webgpu-swap', 'webgpu-fp', 'webgpu-guard', 'emulatorjs-worker']);
  for (const invalid of [['fp','fp'], ['other'], ['direct-block']])
    assert.throws(() => players(true, invalid), /distinct/);
  const desktop = desktopMetrics(line(capture()), true);
  const browser = (target, dispatch) => ({target, guest:{...desktop.guest, dispatch}});
  const swap = browser('webgpu-swap', 4);
  const results = [browser('webgpu-guard', 6), browser('webgpu-fp', 5), swap, browser('webgpu', 0), desktop];
  comparePlayers(results, true, {variants});
  swap.guest.dispatch = 5;
  assert.throws(() => comparePlayers(results, true, {variants}), /binary/);
});

test('guard comparison checks the reported modes independently of run order', () => {
  const variants = ['guard', 'fallback'];
  const desktop = desktopMetrics(line(capture()), true);
  const browser = (target, dispatch) => ({target, guest:{...desktop.guest, dispatch}});
  const guard = browser('webgpu-guard', 6);
  const fallback = browser('webgpu-fallback', 7);
  const results = [desktop, browser('webgpu', 0), guard, fallback];
  assert.deepEqual(players(true, variants), results.map(row => row.target));
  comparePlayers(results, true, {variants});
  comparePlayers(results.reverse(), true, {variants});
  fallback.guest.dispatch = guard.guest.dispatch;
  assert.throws(() => comparePlayers(results, true, {variants}), /binary/);
});
