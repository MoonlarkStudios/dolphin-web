import assert from 'node:assert/strict';
import {test} from 'node:test';
import {commandQueue, connect, fieldTimer} from '../browser/control.js';
import {checkBudget, stopAndPersist} from '../browser/checkpoint.js';
import {session} from '../dist/session.js';
import {checkBrowserMemory, checkProbeSymbols, checkStagedTimer, probeSetFile, verifyProbeSet} from '../scripts/browser-engine.mjs';

test('selective direct builds reject stale probes even with valid individual manifests', () => {
  const set = {baseline:{wasm:'reference'}, both:{wasm:'control'}, lookup:{wasm:'candidate'}};
  const file = value => Buffer.from(JSON.stringify(value));
  const files = new Map([[probeSetFile, file(set)],
    ['libretro-build/browser-probe/engine.json', file(set.baseline)],
    ['libretro-build/browser-probe-both/engine.json', file(set.both)],
    ['libretro-build/browser-probe-lookup/engine.json', file(set.lookup)],
    ['libretro-build/browser-probe-block/engine.json', file({wasm:'leftover'})]]);
  const verify = names => verifyProbeSet(names, path => files.get(path));
  assert.deepEqual(verify(['lookup', 'both']), file(set));
  assert.deepEqual(verify(['both']), file(set));
  assert.throws(() => verify(['both', 'block']), /built together/);
  files.set('libretro-build/browser-probe-both/engine.json', file({wasm:'different'}));
  assert.throws(() => verify(['both', 'lookup']), /built together/);
  files.set('libretro-build/browser-probe/engine.json', file({wasm:'different'}));
  assert.throws(() => verify(['lookup']), /built together/);
});

test('a no-op probe build cannot publish a different symbol map', () => {
  const pair = {wasm:'wasm', symbols:'map'};
  checkProbeSymbols(pair, {...pair});
  checkProbeSymbols(pair, {wasm:'new', symbols:'new'});
  assert.throws(() => checkProbeSymbols(pair, {...pair, symbols:'stale'}), /Symbol map/);
  assert.throws(() => checkProbeSymbols(pair, {wasm:'wasm'}), /Symbol map/);
});

test('dynamic blocks and the engine require one fixed, shared wasm32 memory', () => {
  const memory = {module:'minified', minimum:100, maximum:100, shared:true, memory64:false};
  const check = imports => checkBrowserMemory({imports, pages:[100]});
  check([memory]);
  for (const imports of [[], [memory, memory], [{...memory, minimum:99}], [{...memory, maximum:null}],
    [{...memory, shared:false}], [{...memory, memory64:true}]]) {
    assert.throws(() => check(imports), /pinned JIT/);
  }
});

test('timed comparisons reject any stale scheduling module', () => {
  for (const name of ['worker.js', 'control.js', 'runtime.js', 'frame.js']) {
    const read = path => Buffer.from(path === 'browser/' + name ? 'changed' : 'staged');
    assert.throws(() => checkStagedTimer(read), /Stale direct host/);
  }
});

test('worker subtracts turn work and reports the actual scheduled wake across overruns and controls', () => {
  const starts = [];
  const timer = fieldTimer((now, scheduled, requested) => {
    starts.push([now, scheduled, requested]);
    return now + 16.75;
  });
  assert.equal(timer.arm(timer.begin(0), 4), 12.75);
  assert.equal(timer.arm(timer.begin(17), 50), 0);
  assert.equal(timer.arm(timer.begin(54), 54), 16.75);
  timer.reset();
  assert.equal(timer.arm(timer.begin(510), 516), 10.75);
  assert.deepEqual(starts, [[0, -1, 0], [17, 16.75, 12.75], [54, 50, 0], [510, -1, 0]]);
});

test('an asynchronous state transfer excludes queued audio jobs even if rejected', async () => {
  const calls = [], pending = Promise.withResolvers();
  const commands = commandQueue(async job => {
    calls.push(job);
    if (job === 'import') await pending.promise;
  });
  const load = commands.submit('import');
  const audio = commands.submit('audio');
  await Promise.resolve();
  assert.deepEqual(calls, ['import']);
  assert.equal(commands.busy, true);
  pending.reject(Error('rejected'));
  await assert.rejects(load, /rejected/);
  await audio;
  assert.deepEqual(calls, ['import', 'audio']);
  assert.equal(commands.busy, false);
});

test('fatal failure rejects all pending commands and releases the mount only once', async () => {
  let released = 0, stops = 0;
  const worker = {postMessage() {}, terminate() { ++stops; }};
  const lifetime = new AbortController();
  const game = session({}, () => ++released, 'TEST01', 'webgpu', 'session', lifetime.signal);
  const channel = connect(worker, () => assert.fail(), () => lifetime.abort());
  const a = channel.send('boot'), b = channel.send('audio');
  worker.onerror({message:'worker lost'});
  worker.onmessage({data:{id:1, value:42}});
  worker.onmessage({data:{metrics:{}}});
  await assert.rejects(a, /worker lost/);
  await assert.rejects(b, /worker lost/);
  await assert.rejects(channel.send('save'), /worker lost/);
  assert.equal(game.state, 'closed');
  await game.close();
  assert.equal(released, 1);
  assert.equal(stops, 1);
});

test('rejected commands do not close a functioning worker', async () => {
  const worker = {postMessage() {}, terminate() { assert.fail(); }};
  const {send} = connect(worker, () => {}, () => assert.fail());
  const load = send('load');
  worker.onmessage({data:{id:1, error:'invalid state'}});
  await assert.rejects(load, /invalid state/);
  const next = send('flush');
  worker.onmessage({data:{id:2, value:false}});
  assert.equal(await next, false);
});

test('state admission bounds expansion independently of the encoded file before LZ4', () => {
  const input = new Uint8Array(80).subarray(9);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  view.setUint32(28, 3, true);
  view.setUint16(37, 1, true);
  view.setBigUint64(43, 89n << 20n, true);
  checkBudget(input);
  view.setBigUint64(43, 1n << 30n, true);
  assert.throws(() => checkBudget(input), /payload/);
  assert.throws(() => checkBudget(input.subarray(0, 50)), /header/);
  assert.throws(() => checkBudget(input.subarray(0, 47)), /length/);
  assert.throws(() => checkBudget({length:65 << 20}), /length/);
});

test('shutdown persists final card writes after a failed preflush and preserves both errors', async () => {
  let stored, card = 'initial';
  await stopAndPersist(() => { stored = card; }, () => { card = 'final'; }, () => { stored = card; });
  assert.equal(stored, 'final');
  const events = [];
  const step = (name, fails) => async () => { events.push(name); if (fails) throw Error(name); };
  await assert.rejects(stopAndPersist(step('before', true), step('stop'), step('after', true)), /before, after/);
  assert.deepEqual(events, ['before','stop','after']);
  events.length = 0;
  await assert.rejects(stopAndPersist(step('before'), step('stop', true), step('unsafe')), /stop/);
  assert.deepEqual(events, ['before','stop']);
});
