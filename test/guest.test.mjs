import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {compareGuest, guestControls, guestMetrics, loadGuestAssets} from './guest.mjs';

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

test('the linker map is verified locally and never served to the benchmark page', () => {
  const map = 'dolphin_libretro.js.symbols';
  const data = {[map]:'1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)',
    'dolphin-thread-wasm.data':'archive'};
  const hashes = Object.fromEntries(Object.entries(data).map(([name, body]) =>
    [name, createHash('sha256').update(body).digest('hex')]));
  const read = name => name === 'digests.json' ? JSON.stringify(hashes) : Buffer.from(data[name]);
  const {assets, symbols} = loadGuestAssets(read, {linked:true, trace:true, sampleCpu:true});
  assert.equal(symbols.get(1), 'CachedInterpreter::Run()');
  assert.deepEqual([...assets.keys()], ['/data/cores/dolphin-thread-wasm.data']);
  data[map] += '\n3:WrongBuild()';
  assert.throws(() => loadGuestAssets(read, {linked:true, trace:true, sampleCpu:true}), /build mismatch/);
  assert.deepEqual(loadGuestAssets(read, {linked:true, trace:true}).assets, assets);
});

function replay() {
  const samples = Array.from({length:7}, (_, i) => ({
    wall:100 + 5000 * i, ticks:400 + 486000000 * 4 * i, sleep:i * 1000,
    blocks:(0xffffff00 + i * 100000000) >>> 0, compiles:10 + i * 5, compile:i * 500,
    gpuWait:1234 + i * 1000000, gpuWaits:50 + i * 2, discWait:i * 250
  }));
  const timeline = Array.from({length:1441}, (_, i) =>
    [100 + i * 5000 / 240, i * 1000 / 240, 1234 + i * 1000000 / 240]).flat();
  return {samples, warmup:300, fields:1440, polls:1740, hash:123, timeline,
    headroom:1, mask:0x8270000, fused:1, control:0};
}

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

test('linked emission counts exclude warmup and handle periods with no new modules', () => {
  const data = replay();
  for (const [i, sample] of data.samples.entries()) {
    const n = 10 + Math.floor(i / 2);
    sample.emitted = {modules:n, ops:n * 7, bytes:n * 200, body:n * 90, gprs:n * 5};
  }
  const {guest} = guestMetrics(data, 0, {linked:true});
  assert.deepEqual(guest.emitted, {modules:3, ops:21, bytes:600, body:270, gprs:15});
  assert.deepEqual(guest.periods.map(p => p.emitted.modules), [0,1,0,1,0,1]);
  assert.equal(guestMetrics(replay()).guest.emitted, undefined);
  assert.throws(() => guestMetrics(replay(), 0, {linked:true}), /emission counter/);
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
  assert.throws(() => guestMetrics(data, 0, {marks:[], linked:true}), /Missing guest trace/);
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
