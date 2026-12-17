import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {packagedVariants, standaloneFiles} from '../scripts/guest-variants.mjs';
import {browserDirectory, browserProbeNames} from '../scripts/browser-engine.mjs';
import {checkSyncStats} from './sync-budget.mjs';
import {checkCensus} from './guest-census.mjs';
import {checkJoin, joinPolicyCode} from './join/check.mjs';
import {compareGuest, dispatchVariants, guestControls, guestMetrics, guestVariant, loadGuestAssets,
  standaloneVariants} from './guest.mjs';

test('profile assets keep worker isolation and reject a stale binary or archive', () => {
  const names = ['dolphin-core-upstream.js', 'dolphin-core-upstream.wasm', 'dolphin-thread-wasm.data'];
  const hashes = Object.fromEntries(names.map(name => [name, createHash('sha256').update(name).digest('hex')]));
  const read = name => name === 'digests.json' ? JSON.stringify(hashes) : Buffer.from(name);
  const {assets} = loadGuestAssets(read, {linked:false});
  const prefix = '/player/cores/dolphin/';
  assert.equal(assets.get(prefix + names[0]).headers['Cross-Origin-Embedder-Policy'], 'require-corp');
  assert.equal(assets.get(prefix + 'core.lock.json').json.sha256, hashes[names[1]]);
  assert.deepEqual([...loadGuestAssets(read, {linked:true}).assets.keys()], ['/data/cores/' + names[2]]);
  const {assets:traced} = loadGuestAssets(read, {linked:false, trace:true});
  assert.deepEqual(traced.get(prefix + names[1]), assets.get(prefix + names[1]));
  assert.equal(traced.get(prefix + names[0]).body.toString(),
    'globalThis.dolphinGuestTrace=true;\n' + names[0]);
  assert.equal(assets.get(prefix + names[0]).body.toString(), names[0]);
  assert.deepEqual(loadGuestAssets(read, {linked:true, trace:true}), loadGuestAssets(read, {linked:true}));
  for (const stale of names) {
    for (const trace of [true, false])
      assert.throws(() => loadGuestAssets(name => name === stale ? 'stale' : read(name),
        {linked:stale === names[2], trace}), /build mismatch/);
  }
});

test('each player verifies its own linker map locally without serving it to the benchmark page', () => {
  const standalone = 'dolphin-core-upstream.js.symbols', linkedMap = 'dolphin_libretro.js.symbols';
  const data = {[linkedMap]:'1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)',
    [standalone]:'3:CachedInterpreter::Run()\n4:CachedInterpreter::ExecuteOneBlock(bool)',
    'dolphin-thread-wasm.data':'archive', 'dolphin-core-upstream.js':'js', 'dolphin-core-upstream.wasm':'wasm'};
  const hashes = Object.fromEntries(Object.entries(data).map(([name, body]) =>
    [name, createHash('sha256').update(body).digest('hex')]));
  const read = name => name === 'digests.json' ? JSON.stringify(hashes) : Buffer.from(data[name]);
  for (const linked of [true, false]) {
    const options = {linked, trace:true, sampleCpu:true};
    const {assets, symbols} = loadGuestAssets(read, options);
    assert.equal(symbols.get(linked ? 1 : 3), 'CachedInterpreter::Run()');
    assert.ok([...assets.keys()].every(name => !name.endsWith('.symbols')));
    data[linked ? linkedMap : standalone] += '\n5:WrongBuild()';
    assert.throws(() => loadGuestAssets(read, options), /build mismatch/);
    assert.deepEqual(loadGuestAssets(read, {linked, trace:true}).assets, assets);
  }
});

test('dispatch variants keep the verified archive and symbols together on the normal player route', () => {
  const archive = 'dolphin-thread-wasm.data', map = 'dolphin_libretro.js.symbols';
  const data = {};
  for (const folder of ['', 'direct/', 'transitions/']) {
    data[folder + archive] = folder + 'archive';
    data[folder + map] = '1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)\n3:' + folder + 'test';
  }
  const hashes = Object.fromEntries(Object.entries(data).map(([name, body]) =>
    [name, createHash('sha256').update(body).digest('hex')]));
  const read = name => name === 'digests.json' ? JSON.stringify(hashes) : Buffer.from(data[name]);
  for (const variant of dispatchVariants.values()) {
    const options = {linked:true, variant, sampleCpu:true};
    const {assets, symbols} = loadGuestAssets(read, options);
    assert.equal(assets.size, 1);
    assert.equal(assets.get('/data/cores/' + archive).body.toString(), variant.folder + 'archive');
    assert.equal(symbols.get(3), variant.folder + 'test');
    assert.throws(() => loadGuestAssets(read, {linked:false, variant}), /linked/);
    data[variant.folder + map] = data[map];
    assert.throws(() => loadGuestAssets(read, options), /build mismatch/);
    delete hashes[variant.folder + archive];
    assert.throws(() => loadGuestAssets(read, options), /build:guest-dispatch/);
  }
});

test('standalone binary selection is independent of pacing and restricted to standalone guest trials', () => {
  const options = {guest:true, targets:['webgpu']};
  const variant = standaloneVariants.get('fast');
  for (const control of [undefined, 'unlimited', 'sync-idle']) {
    assert.equal(guestVariant(undefined, {...options, control}), undefined);
    assert.equal(guestVariant('fast', {...options, control}), variant);
  }
  assert.equal(guestVariant(undefined, {guest:true, targets:['emulatorjs-worker'], control:'direct-block'}),
    dispatchVariants.get('direct-block'));
  assert.throws(() => guestVariant('other', options), /BENCH_VARIANT/);
  for (const change of [{guest:false}, {targets:['webgpu', 'emulatorjs-worker']}, {control:'direct-block'},
    {control:'inline-jit'}])
    assert.throws(() => guestVariant('fast', {...options, ...change}), /BENCH_VARIANT/);
});

test('direct build and oracle share dispatch defaults and reject invalid probe lists', () => {
  assert.deepEqual(browserProbeNames([]), ['block', 'exit', 'both']);
  assert.deepEqual(browserProbeNames(['both', 'block']), ['both', 'block']);
  for (const names of [['fast'], ['both', 'both'], ['exit', 'unknown'], ['../browser'], ['entry-track'], ['join-idle']])
    assert.throws(() => browserProbeNames(names), /distinct direct variants/);
});

test('browser dispatch builds are isolated from demos, standalone and RetroArch experiments', () => {
  const options = {guest:true, targets:['direct']};
  for (const [name, mode] of [['block', 8], ['exit', 9], ['both', 10],
    ['masked', 11], ['lookup', 12], ['select', 13], ['loads', 14], ['frame', 15], ['chain', 16],
    ['census', 17], ['join', 18], ['entry', 19]]) {
    const expected = {mode, linked:true, ...(name === 'masked' && {build:'guard'}),
      ...(name === 'census' && {diagnostic:true}), ...(['join', 'entry'].includes(name) && {joined:true})};
    assert.deepEqual(guestVariant(name, options), expected);
    assert.deepEqual(guestVariant(name, {...options, control:'sync-idle'}), expected);
    assert.equal(browserDirectory(true, name), 'libretro-build/browser-probe-' + name + '/');
    assert.throws(() => browserDirectory(false, name), /variant/);
    for (const change of [{guest:false}, {targets:['emulatorjs-worker']}, {targets:['webgpu']},
      {targets:['direct', 'webgpu']}, {control:'direct-block'}, {control:'unlimited'}])
      assert.throws(() => guestVariant(name, {...options, ...change}), /BENCH_VARIANT/);
  }
  assert.throws(() => browserDirectory(true, '../browser'), /variant/);
  assert.throws(() => guestVariant('fast', options), /BENCH_VARIANT/);
});

test('standalone build groups reject missing siblings and repeated WASM binaries', () => {
  const wasm = 'dolphin-core-upstream.wasm';
  const manifest = {[wasm]:'original'};
  const add = name => {
    for (const file of standaloneFiles) manifest[name + '/' + file] = name;
  };
  add('fast');
  const enabled = () => packagedVariants(manifest).map(([name]) => name);
  assert.deepEqual(enabled(), ['fast']);
  add('swap');
  assert.throws(enabled, /build:guest-codegen/);
  add('fp');
  for (const repeated of ['original', 'fast', 'swap']) {
    manifest['fp/' + wasm] = repeated;
    assert.throws(enabled, /Repeated WASM/);
  }
  manifest['fp/' + wasm] = 'fp';
  assert.deepEqual(enabled(), ['fast', 'swap', 'fp']);
  add('guard');
  assert.throws(enabled, /build:guest-guard/);
  add('fallback');
  assert.deepEqual(enabled(), ['fast', 'swap', 'fp', 'guard', 'fallback']);
  manifest['fallback/' + wasm] = manifest['guard/' + wasm];
  assert.throws(enabled, /Repeated WASM/);
  add('fallback');
  for (const name of ['guard', 'fallback']) {
    for (const file of standaloneFiles) {
      delete manifest[name + '/' + file];
      assert.throws(enabled, /build:guest-guard/);
      add(name);
    }
  }
  for (const file of standaloneFiles) {
    delete manifest['swap/' + file];
    assert.throws(enabled, /build:guest-codegen/);
    add('swap');
  }
});

test('standalone variants keep the glue, locked wasm and local symbols from one verified build', () => {
  const glue = 'dolphin-core-upstream.js', wasm = 'dolphin-core-upstream.wasm', map = glue + '.symbols';
  const data = {};
  for (const folder of ['', 'fast/']) {
    data[folder + glue] = folder + 'js';
    data[folder + wasm] = folder + 'wasm';
    data[folder + map] = '1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)\n3:' + folder + 'test';
  }
  const hashes = Object.fromEntries(Object.entries(data).map(([name, body]) =>
    [name, createHash('sha256').update(body).digest('hex')]));
  const read = name => name === 'digests.json' ? JSON.stringify(hashes) : Buffer.from(data[name]);
  const options = {linked:false, trace:true, sampleCpu:true, variant:standaloneVariants.get('fast')};
  const {assets, symbols} = loadGuestAssets(read, options);
  const prefix = '/player/cores/dolphin/';
  assert.equal(assets.size, 3);
  assert.equal(assets.get(prefix + glue).body.toString(), 'globalThis.dolphinGuestTrace=true;\nfast/js');
  assert.equal(assets.get(prefix + wasm).body.toString(), 'fast/wasm');
  assert.equal(assets.get(prefix + 'core.lock.json').json.sha256, hashes['fast/' + wasm]);
  assert.equal(symbols.get(3), 'fast/test');
  assert.throws(() => loadGuestAssets(read, {...options, linked:true}), /standalone/);
  for (const stale of [glue, wasm, map]) {
    const swapped = name => name === 'fast/' + stale ? read(stale) : read(name);
    assert.throws(() => loadGuestAssets(swapped, options), /build mismatch/);
  }
  delete hashes['fast/' + glue];
  assert.throws(() => loadGuestAssets(read, options), /build:guest-fast/);
});

function replay(speed = 1) {
  const samples = Array.from({length:7}, (_, i) => ({
    wall:100 + 5000 * i, ticks:400 + 486000000 * 4 * i, sleep:i * 1000,
    blocks:(0xffffff00 + i * 100000000) >>> 0, compiles:10 + i * 5, compile:i * 500,
    gpuWait:1234 + i * 1000000, gpuWaits:50 + i * 2, discWait:i * 250, newPresents:i * 240
  }));
  const timeline = Array.from({length:1441}, (_, i) =>
    [100 + i * 5000 / 240, i * 1000 / 240, 1234 + i * 1000000 / 240]).flat();
  return {samples, warmup:300, fields:1440, polls:1740, hash:123, timeline,
    headroom:1, mask:0x8270000, fused:1, control:0, dispatch:0, speed, syncOnIdle:false};
}

const inactiveSync = {budgetUs:0, waits:0, reached:0, timeouts:0, interrupted:0, pauses:0, requestedUs:0,
  elapsedUs:0, overshootUs:0, maxFieldUs:0, clockErrors:0, waitedFields:0, spentFields:0};

test('bounded synchronization distinguishes requested delays, elapsed time and late wakeups', () => {
  const stats = {budgetUs:1000, waits:3, reached:1, timeouts:1, interrupted:1, pauses:6, requestedUs:300,
    elapsedUs:1300, overshootUs:100, maxFieldUs:1100, clockErrors:0, waitedFields:2, spentFields:1};
  const check = change => checkSyncStats({...stats, ...change}, 1000, 2, 3);
  check({});
  check({pauses:3, requestedUs:150, elapsedUs:1500, maxFieldUs:1100});
  for (const invalid of [{budgetUs:500}, {clockErrors:1}, {interrupted:undefined}, {waits:2},
    {reached:-1}, {spentFields:0}, {waitedFields:3}, {pauses:2}, {pauses:65}, {pauses:6.5},
    {requestedUs:301}, {requestedUs:5}, {requestedUs:99}, {pauses:60, requestedUs:2001}, {elapsedUs:NaN},
    {elapsedUs:1099}, {maxFieldUs:Infinity}, {overshootUs:100.5}, {overshootUs:99}])
    assert.throws(() => check(invalid), /synchronization|bounded FIFO/);
  assert.throws(() => checkSyncStats(stats, 1000, 2, 1), /wait times/);
  assert.throws(() => checkSyncStats({...inactiveSync, budgetUs:1000}, 1000, 2, 1), /did not wait/);
  assert.throws(() => checkSyncStats({...inactiveSync, pauses:1}, 0, 2, 1), /Unexpected/);
});

test('the bounded experiment rejects stale builds, other hosts and conflicting controls', () => {
  const data = {...replay(0), recovery:false};
  const options = {linked:true, expectedRecovery:false};
  assert.throws(() => guestMetrics(data, 0, options), /budget mismatch/);
  assert.throws(() => guestMetrics({...replay(), syncStats:inactiveSync}), /FIFO synchronization/);
  assert.throws(() => guestMetrics(data, 0, {...options, syncBudgetUs:1000}), /FIFO synchronization/);
  data.pictures = {};
  const bounded = {...options, pictures:true, marks:[], syncBudgetUs:1000};
  assert.throws(() => guestMetrics({...data, syncStats:inactiveSync}, 0, bounded), /budget mismatch/);
  assert.throws(() => guestMetrics({...data, recovery:true}, 0, {...bounded, expectedRecovery:true}),
    /FIFO synchronization/);
  assert.throws(() => guestMetrics({...data, syncOnIdle:true}, 0, {...bounded, pacing:'sync-idle'}),
    /FIFO synchronization/);
});

test('direct probe reports its active timer policy independently of the dispatch arm', () => {
  const data = {...replay(0), syncStats:inactiveSync};
  for (const sample of data.samples) sample.emitted = {modules:0, ops:0, bytes:0, body:0, gprs:0};
  const options = {linked:true, expectedRecovery:false};
  assert.throws(() => guestMetrics(data, 0, options), /timer policy/);
  data.recovery = false;
  assert.equal(guestMetrics(data, 0, options).guest.recovery, false);
  assert.throws(() => guestMetrics(data, 0, {linked:true}), /timer policy/);
  data.recovery = true;
  assert.throws(() => guestMetrics(data, 0, options), /timer policy/);
  data.dispatch = 10;
  const variant = guestVariant('both', {guest:true, targets:['direct']});
  const result = guestMetrics(data, 0, {...options, expectedRecovery:true, variant});
  assert.equal(result.guest.recovery, true);
  assert.equal(result.guest.dispatch, 10);
});

test('picture attribution requires an explicit direct trace and a rebuilt probe', () => {
  const data = {...replay(0), recovery:false, syncStats:inactiveSync};
  const opts = {linked:true, expectedRecovery:false, pictures:true, marks:[]};
  assert.throws(() => guestMetrics(data, 0, opts), /picture probe/);
  data.pictures = {};
  assert.throws(() => guestMetrics(data, 0, {...opts, pictures:false}), /picture probe/);
  assert.throws(() => guestMetrics(data, 0, {...opts, marks:undefined}), /picture probe/);
  assert.throws(() => guestMetrics(data, 0, {...opts, expectedRecovery:undefined}), /picture probe/);
  assert.throws(() => guestMetrics(data, 0, opts), /picture boundaries/);
  for (const key of ['xfb', 'vi', 'viKinds', 'deadline', 'leadHalfLines']) {
    data.pictures = {[key]:0};
    assert.throws(() => guestMetrics(data, 0, opts), /Unexpected XFB or VI diagnostic/);
  }
});

test('block census checks coverage, local counts and diagnostic isolation', () => {
  const pairs = {linked:2, self:0, returns:1, noCalls:1, simple:2, selfNoCalls:0,
    trained:2, untracked:0, predicted:2, disjoint:1, disjointNoCalls:1, disjointSimple:1};
  const paths = {linked:2, memory:0, other:0, fma:0, stateful:0, mode:0, pending:0, cold:1,
    admitted:2, emittedMemory:1, emittedStateful:1, hit:2, any8:2, two:1, four:2, eight:2,
    starts:1, reach4:0, reach8:0, loads:4, adjacent:2, forwarded:1, retained:3,
    trainedWide:2, wideHit:2, wide4:2, wide8:2, any4:2};
  const fallthrough = {complete:3, branches:3, control:0, memory:0, fp:0, other:0,
    eligible:3, taken:1, fall:2, budget:0, stopped:0, unsafe:0, unlinked:0, partial:0,
    complex:0, continued:2, disjoint:1, writes:4, forwarded:2, overwritten:1};
  const census = {entries:3, ops:25, locals:29, present:7, loaded:5, skipped:2, shortBlocks:2,
    hottest:2, active:2, errors:0, pairs, paths, fallthrough};
  checkCensus(census, 3);
  const empty = Object.fromEntries(Object.keys(fallthrough).map(key => [key, 0]));
  assert.throws(() => checkCensus({...census, fallthrough:empty}, 3), /fallthrough census/);
  assert.throws(() => checkCensus({...census, fallthrough:{...empty, complete:3, branches:3,
    eligible:3, fall:3, complex:3}}, 3), /fallthrough census/);
  for (const key of Object.keys(fallthrough))
    assert.throws(() => checkCensus({...census, fallthrough:{...fallthrough, [key]:undefined}}, 3),
      /fallthrough census/);
  for (const change of [{complete:4}, {complete:2}, {other:1}, {fp:-1}, {eligible:2},
    {taken:0}, {unsafe:1}, {disjoint:0}, {disjoint:2}, {writes:2}, {writes:8},
    {forwarded:4}, {overwritten:3, forwarded:0}, {writes:7, forwarded:6}])
    assert.throws(() => checkCensus({...census, fallthrough:{...fallthrough, ...change}}, 3),
      /fallthrough census/);
  checkCensus({...census, fallthrough:{...fallthrough, complex:2, continued:0, disjoint:0,
    writes:0, forwarded:0, overwritten:0}}, 3);
  for (const change of [{memory:1}, {other:1}, {fma:2}, {cold:0}, {mode:1}, {linked:1},
    {emittedStateful:2}, {emittedMemory:2}, {pending:1}, {hit:3}, {any8:1}, {two:0},
    {four:1}, {eight:1}, {starts:0}, {reach4:1}, {reach8:1}, {loads:6}, {forwarded:3},
    {adjacent:4}, {retained:5}, {stateful:undefined}, {trainedWide:1025}, {wideHit:1},
    {wide4:1}, {wide8:1}, {any4:1}, {trainedWide:3}])
    assert.throws(() => checkCensus({...census, paths:{...paths, ...change}}, 3), /path census/);
  assert.throws(() => checkCensus({...census, paths:undefined}, 3), /path census/);
  const misses = {...pairs, predicted:0, disjoint:0, disjointNoCalls:0, disjointSimple:0};
  const noHits = {...paths, hit:0, two:0, four:0, eight:0, wideHit:0, wide4:0, wide8:0,
    starts:0, loads:0, adjacent:0, forwarded:0, retained:0};
  checkCensus({...census, pairs:misses, paths:noHits}, 3);
  assert.throws(() => checkCensus({...census, pairs:{...misses, trained:0}}, 3), /pair census/);
  for (const change of [{trained:257}, {trained:0}, {untracked:-1}, {predicted:3}, {linked:3},
    {disjoint:2}, {disjoint:0}, {self:2}, {returns:2}, {noCalls:3}, {simple:0}, {selfNoCalls:1},
    {disjointNoCalls:2}, {disjointSimple:0}, {returns:undefined}])
    assert.throws(() => checkCensus({...census, pairs:{...pairs, ...change}}, 3), /pair census/);
  assert.throws(() => checkCensus({...census, pairs:undefined}, 3), /pair census/);
  assert.throws(() => checkCensus(census, 2), /census/);
  for (const change of [{errors:1}, {ops:10}, {entries:0}, {active:3}, {hottest:1}, {shortBlocks:4},
    {locals:27}, {locals:89}, {skipped:3}, {skipped:0}, {loaded:8}, {present:undefined}])
    assert.throws(() => checkCensus({...census, ...change}, 3), /census/);
  const variant = guestVariant('census', {guest:true, targets:['direct'], control:'sync-idle'});
  assert.throws(() => guestMetrics({...replay(), census}), /census/);
  assert.throws(() => guestMetrics(replay(), 0, {variant}), /census/);
  assert.throws(() => guestMetrics({...replay(), census}, 0, {variant}), /census/);
});

test('four-block join accounts for work up to the last possible edge of each exit', () => {
  const join = {installed:127, rejected:1, bytes:2048, skipped:48, compileMs:0.025,
    policy:0, warmAttempts:2, helpers:9, bypassed:0,
    captured:10240, denied:1, missing:2, untracked:3,
    attempts:4, full:2, stops:1, halts:1, inside:11, barriers:1};
  checkJoin(join, 15);
  checkJoin({...join, installed:128, rejected:0, inside:6}, 10);
  assert.throws(() => checkJoin(join, 14), /join/);
  for (const key of Object.keys(join))
    assert.throws(() => checkJoin({...join, [key]:undefined}, 15), /join/);
  for (const change of [{installed:0}, {installed:129, rejected:0}, {rejected:2}, {rejected:-1},
    {policy:1}, {warmAttempts:0}, {helpers:0}, {bypassed:1},
    {captured:0}, {captured:67108865}, {denied:-1}, {missing:-1}, {untracked:-1}, {skipped:127 * 96 + 1},
    {bytes:0}, {bytes:0.5}, {skipped:0}, {compileMs:0}, {compileMs:Infinity}, {compileMs:'1'},
    {attempts:0}, {attempts:5}, {full:0, halts:3, inside:0}, {inside:5}, {inside:12}, {barriers:2}])
    assert.throws(() => checkJoin({...join, ...change}, 20), /join/);
});

test('join controls attest to warmup, helper marking and real eligible lookups', () => {
  const lookup = {installed:1, rejected:0, bytes:64, skipped:1, compileMs:1,
    captured:4096, denied:0, missing:0, untracked:0, policy:1, warmAttempts:3, helpers:21, bypassed:8,
    attempts:0, full:0, stops:0, halts:0, inside:0, barriers:0};
  const track = {...lookup, policy:2, bypassed:0};
  const idle = {...track, policy:3, helpers:0};
  checkJoin(lookup, 8, 'lookup');
  checkJoin(track, 8, 'track');
  checkJoin(idle, 8, 'idle');
  assert.throws(() => checkJoin(lookup, 7, 'lookup'), /join/);
  assert.throws(() => checkJoin(lookup, 8, 'track'), /join/);
  assert.throws(() => checkJoin({...track, helpers:0}, 8, 'track'), /join/);
  assert.throws(() => checkJoin({...idle, helpers:1}, 8, 'idle'), /join/);
  for (const change of [{bypassed:0}, {bypassed:-1}, {helpers:0}, {warmAttempts:0},
    {attempts:1}, {full:1}, {stops:1}, {halts:1}, {inside:1}, {barriers:1}])
    assert.throws(() => checkJoin({...lookup, ...change}, 8, 'lookup'), /join/);
  for (const name of ['', '0', 'join', 'other']) assert.throws(() => joinPolicyCode(name), /join/);
});

for (const [name, dispatch] of [['join', 18], ['entry', 19]]) {
  test(name + ' requires four-block execution and preserves measured speed', () => {
    const join = {installed:1, rejected:0, bytes:64, skipped:1, compileMs:1,
      policy:0, warmAttempts:1, helpers:3, bypassed:0,
      captured:4096, denied:0, missing:0, untracked:0,
      attempts:1, full:1, stops:0, halts:0, inside:3, barriers:0};
    const data = {...replay(0), recovery:false, syncStats:inactiveSync, dispatch, join};
    for (const s of data.samples) s.emitted = {modules:0, ops:0, bytes:0, body:0, gprs:0};
    const variant = guestVariant(name, {guest:true, targets:['direct']});
    const options = {linked:true, expectedRecovery:false, variant};
    assert.throws(() => guestMetrics({...data, dispatch:dispatch === 18 ? 19 : 18}, 0, options), /dispatch/);
    const {guest, speedPercent} = guestMetrics(data, 0, options);
    assert.deepEqual(guest.join, join);
    assert.equal(speedPercent, 80);
    assert.throws(() => guestMetrics(data, 0, {...options, joinPolicy:'lookup'}), /join/);
    for (const invalid of [undefined, null, {...join, attempts:150000001, full:150000001, inside:450000003}])
      assert.throws(() => guestMetrics({...data, join:invalid}, 0, options), /join/);
    assert.throws(() => guestMetrics({...replay(), join}), /join/);
    assert.ok(!('join' in guestMetrics(replay()).guest));
  });
}

test('direct idle synchronization keeps host pacing and must be confirmed by Dolphin', () => {
  const data = {...replay(0), recovery:false, dispatch:10, syncStats:inactiveSync};
  for (const s of data.samples) s.emitted = {modules:0, ops:0, bytes:0, body:0, gprs:0};
  const options = {linked:true, expectedRecovery:false, pacing:'sync-idle',
    variant:guestVariant('both', {targets:['direct'], guest:true, control:'sync-idle'})};
  assert.throws(() => guestMetrics(data, 0, options), /GPU synchronization/);
  data.syncOnIdle = true;
  const {guest} = guestMetrics(data, 0, options);
  assert.equal(guest.speed, 0);
  assert.equal(guest.syncOnIdle, true);
  assert.throws(() => guestMetrics(data, 0, {...options, pacing:undefined}), /GPU synchronization/);
  assert.throws(() => guestMetrics(data, 0, {...options, pacing:'unlimited'}), /speed limit/);
  assert.throws(() => guestMetrics({...data, recovery:undefined}, 0,
    {linked:true, pacing:'sync-idle'}), /GPU synchronization/);
});

test('unlimited standalone replay rejects a speed cap, missing probe or throttle sleep', () => {
  const unlimited = {pacing:'unlimited'};
  assert.throws(() => guestMetrics(replay(), 0, unlimited), /speed limit/);
  assert.throws(() => guestMetrics({...replay(), speed:undefined}), /speed limit/);
  assert.throws(() => guestMetrics(replay(0), 0, {...unlimited, linked:true}), /speed limit/);
  const data = replay(0);
  assert.throws(() => guestMetrics(data, 0, unlimited), /GPU synchronization/);
  data.syncOnIdle = true;
  assert.throws(() => guestMetrics(data, 0, unlimited), /throttle sleep/);
  for (const s of data.samples) s.sleep = 0;
  for (let i = 1; i < data.timeline.length; i += 3) data.timeline[i] = 0;
  assert.equal(guestMetrics(data, 0, unlimited).guest.speed, 0);
  const fast = {...unlimited, variant:standaloneVariants.get('fast')};
  assert.throws(() => guestMetrics(data, 0, fast), /dispatch mismatch/);
  const candidate = {...data, dispatch:3};
  assert.equal(guestMetrics(candidate, 0, fast).guest.dispatch, 3);
  assert.throws(() => guestMetrics(candidate, 0, unlimited), /dispatch mismatch/);
  assert.throws(() => guestMetrics({...candidate, syncOnIdle:false}, 0, {variant:fast.variant, linked:true}),
    /dispatch mismatch/);
  const paced = {...replay(), syncOnIdle:true};
  assert.equal(guestMetrics(paced, 0, {pacing:'sync-idle'}).guest.speed, 1);
  assert.throws(() => guestMetrics(paced, 0, unlimited), /speed limit/);
});

test('a stalled video period invalidates an otherwise healthy guest replay', () => {
  const data = replay();
  assert.equal(guestMetrics(data).guest.newPresents, 1440);
  data.samples[3].newPresents = data.samples[2].newPresents;
  assert.throws(() => guestMetrics(data), /fresh guest pictures/);
});

test('guest profiles verify the active compiler settings and guest input stream', () => {
  const original = guestMetrics(replay()).guest;
  const other = guestMetrics(replay()).guest;
  compareGuest(original, other);
  assert.throws(() => guestMetrics(replay(), 1), /JIT configuration/);
  assert.throws(() => guestMetrics(replay(), 2), /JIT configuration/);
  guestMetrics({...replay(), control:3, mask:0, fused:0}, 3);
  assert.throws(() => compareGuest(original, {...other, hash:124}), /replay mismatch/);
  assert.throws(() => compareGuest(original, {...other, fused:0}), /arithmetic/);
  other.periods[2].ticks += 81001;
  assert.throws(() => compareGuest(original, other), /clock mismatch/);
});

test('worker trials reject stale controls and independently check the active register strategy', () => {
  for (const policy of ['early-resume', 'wake-slot']) {
    const control = guestControls.get(policy);
    assert.throws(() => guestMetrics(replay(), control), /control mismatch/);
    guestMetrics({...replay(), control}, control);
    assert.throws(() => guestMetrics({...replay(), control}), /control mismatch/);
  }
  const control = guestControls.get('regshape-x64');
  assert.throws(() => guestMetrics({...replay(), control}, control), /JIT configuration/);
  guestMetrics({...replay(), mask:0x18270000, control}, control);
  assert.throws(() => guestMetrics({...replay(), control:undefined}), /Rebuild/);
});

test('dispatch reports verify the compiled mode and separate warmup from redispatches', () => {
  const data = replay(0);
  const direct = {linked:true, variant:dispatchVariants.get('direct-block')};
  const counted = {linked:true, variant:dispatchVariants.get('count-transitions')};
  for (const [i, sample] of data.samples.entries()) {
    sample.emitted = {modules:0, ops:0, bytes:0, body:0, gprs:0};
    sample.transitions = {entries:100 + i, linked:2**32 + 2*i, fallback:3*i, misses:i, pairs:4*i};
  }
  data.dispatch = 2;
  const {guest} = guestMetrics(data, 0, counted);
  assert.deepEqual(guest.transitions, {entries:6, linked:12, fallback:18, misses:6, pairs:24});
  assert.ok(guest.periods.every(p => p.transitions.pairs === 4));
  assert.throws(() => guestMetrics(data, 0, direct), /dispatch mismatch/);
  assert.throws(() => guestMetrics({...data, dispatch:1}, 0, direct), /Unexpected guest transition/);
  for (const change of [{linked:0}, {entries:undefined}, {misses:2}, {pairs:6}, {fallback:.5}]) {
    const broken = structuredClone(data);
    Object.assign(broken.samples[1].transitions, change);
    assert.throws(() => guestMetrics(broken, 0, counted), /transition/);
  }
  for (const s of data.samples) delete s.transitions;
  assert.throws(() => guestMetrics(data, 0, counted), /transition/);
  data.dispatch = 1;
  assert.equal(guestMetrics(data, 0, direct).guest.transitions, undefined);
  assert.throws(() => guestMetrics(data, 0, {linked:true}), /dispatch mismatch/);
  assert.throws(() => guestMetrics({...data, dispatch:undefined}, 0, {linked:true}), /dispatch mismatch/);
});

test('linked emission counts exclude warmup and handle periods with no new modules', () => {
  const data = replay(0);
  for (const [i, sample] of data.samples.entries()) {
    const n = 10 + Math.floor(i / 2);
    sample.emitted = {modules:n, ops:n * 7, bytes:n * 200, body:n * 90, gprs:n * 5};
  }
  const {guest} = guestMetrics(data, 0, {linked:true});
  assert.deepEqual(guest.emitted, {modules:3, ops:21, bytes:600, body:270, gprs:15});
  assert.deepEqual(guest.periods.map(p => p.emitted.modules), [0,1,0,1,0,1]);
  assert.equal(guestMetrics(replay()).guest.emitted, undefined);
  assert.throws(() => guestMetrics(replay(0), 0, {linked:true}), /emission counter/);
  const control = guestControls.get('regshape-x64');
  assert.throws(() => guestMetrics({...data, control, mask:0x18270000}, control, {linked:true}),
    /Inconsistent guest emission/);
  for (const change of [{bytes:0}, {ops:2.5}, {gprs:undefined}, {body:4000}, {modules:42}]) {
    const broken = structuredClone(data);
    Object.assign(broken.samples[4].emitted, change);
    assert.throws(() => guestMetrics(broken, 0, {linked:true}), /emission/);
  }
});

test('guest rates use matched field boundaries, subtract warmup and unwrap JIT counters', () => {
  const {guest, seconds, speedPercent} = guestMetrics(replay());
  assert.equal(seconds, 30);
  assert.equal(speedPercent, 80);
  assert.equal(guest.guestSeconds, 24);
  assert.equal(guest.blocks, 600000000);
  assert.equal(guest.gpuWaits, 12);
  assert.equal(guest.gpuWaitMs, 6000);
  assert.equal(guest.discWaitMs, 1.5);
  assert.equal(guest.compileMs, 3);
  assert.equal(guest.compiles, 30);
  assert.equal(guest.periods.length, 6);
  assert.equal('thread' in guest, false);
});

test('the trace follows the same guest window and rejects an old build without marks', () => {
  const data = replay();
  const marks = Array.from({length:data.fields + 1}, (_, i) => ({
    name:'dolphin.field.' + i, pid:1, tid:3, ts:Math.round(data.timeline[i * 3] * 1000), tts:10000 * i
  }));
  const {guest} = guestMetrics(data, 0, {marks, linked:false});
  assert.equal(guest.thread.all.fields, guest.fields);
  assert.equal(guest.thread.slow.fields, guest.slowFields);
  assert.equal(guest.thread.all.cpuMs, 14400);
  assert.equal(guest.thread.periods.length, guest.periods.length);
  for (const {all} of guest.thread.periods) assert.equal(all.cpuMs, 2400);
  assert.ok(guest.thread.maxSkewMs < .001);
  assert.throws(() => guestMetrics({...data, speed:0}, 0, {marks:[], linked:true}), /Missing guest trace/);
});

test('guest measurement rejects missing input, stalled execution and incomplete counters', () => {
  for (const change of [{polls:0}, {fields:1439}, {headroom:0}, {hash:-1}, {samples:[]}])
    assert.throws(() => guestMetrics({...replay(), ...change}), /Incomplete guest profile/);
  for (const key of ['ticks', 'wall', 'blocks', 'compiles', 'sleep', 'gpuWait', 'discWait']) {
    const data = replay();
    delete data.samples[3][key];
    assert.throws(() => guestMetrics(data), /Invalid guest counter/);
  }
  const data = replay();
  data.samples[1].ticks = data.samples[0].ticks;
  assert.throws(() => guestMetrics(data), /Missing CPU progress/);
});

test('long guest fields retain their own throttle and GPU waits across period boundaries', () => {
  const data = replay();
  // Delay 15 fields in one period, compensating in the following fields.
  for (let i = 241; i < 271; i += 2) data.timeline[3 * i] += 16;
  const {guest} = guestMetrics(data);
  assert.equal(guest.slowFields, 15);
  assert.equal(guest.slowThresholdMs, 1000 / 30);
  assert.deepEqual(guest.periods.map(p => p.slowFields), [0, 15, 0, 0, 0, 0]);
  assert.equal(guest.slowWallMs.toFixed(1), '552.5');
  assert.equal(guest.slowSleepMs.toFixed(4), '0.0625');
  assert.equal(guest.slowGpuWaitMs.toFixed(1), '62.5');
  assert.equal(guest.fieldP95Ms.toFixed(2), '20.83');
  assert.equal(guest.fieldP99Ms.toFixed(2), '36.83');
  assert.equal(guest.fieldMaxMs.toFixed(2), '36.83');
});

test('guest timelines reject stale builds, nonnumeric values, resets and mismatched boundaries', () => {
  for (const timeline of [undefined, [], [1, 2, 3]]) {
    assert.throws(() => guestMetrics({...replay(), timeline}), /Invalid guest timeline/);
  }
  for (const [index, value] of [[6, 1], [7, 1], [8, 1], [720, 9999], [5, null]]) {
    const data = replay();
    data.timeline[index] = value;
    assert.throws(() => guestMetrics(data), /timeline/);
  }
});
