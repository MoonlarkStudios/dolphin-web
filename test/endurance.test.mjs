// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EventEmitter} from 'node:events';
import {options, release, rss, summarize, failureSignal, observeFailures} from './endurance.mjs';
import {startGameplay} from './endurance-session.mjs';
import {audioCoverage} from './audio-schedule.mjs';

test('one 30-minute session by default and explicit shorter smoke durations', () => {
  const env = {GAMECUBE_DISC:'local.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'package'};
  assert.equal(options(env).seconds, 1800);
  assert.equal(options({...env, ENDURANCE_SECONDS:'60'}).seconds, 60);
  for (const seconds of ['0','29','31','-60','abc','Infinity','86430'])
    assert.throws(() => options({...env, ENDURANCE_SECONDS:seconds}), /multiple/);
  assert.throws(() => options({...env, GAMECUBE_STATE:''}), /GAMECUBE_STATE/);
});

test('only verified release entries and the local demo are served', t => {
  const dir = mkdtempSync(join(tmpdir(), 'endurance-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const core = 'data/cores/dolphin-thread-wasm.data';
  mkdirSync(join(dir, 'data/cores'), {recursive:true});
  writeFileSync(join(dir, core), 'abc');
  writeFileSync(join(dir, 'private.iso'), 'private');
  const files = {[core]:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'};
  const publish = (version, other) => writeFileSync(join(dir, 'manifest.json'),
    JSON.stringify({version, files:{...files, ...other}}));
  publish('4.2.3-1');
  assert.throws(() => release(dir), /optimized/);
  publish('4.2.3-3', {'data/../outside.js':files[core]});
  assert.throws(() => release(dir), /route/);
  mkdirSync(join(dir, 'licenses'));
  writeFileSync(join(dir, 'licenses/libretro.txt'), 'abc');
  writeFileSync(join(dir, 'sources.json'), 'abc');
  for (const entry of ['sources.json', 'licenses/libretro.txt']) {
    publish('4.2.3-3', {[entry]:files[core]});
    assert.throws(() => release(dir), /provenance/);
  }
  publish('4.2.3-3', {'sources.json':'wrong'});
  assert.throws(() => release(dir), /checksum/);
  publish('4.2.3-3', {'licenses/../data/loader.txt':files[core]});
  assert.throws(() => release(dir), /route/);
  symlinkSync(join(dir, 'licenses'), join(dir, 'data/link'));
  publish('4.2.3-3', {'data/link/test.js':files[core]});
  assert.throws(() => release(dir), /symlinks/);
  symlinkSync(join(dir, 'private.iso'), join(dir, 'data/file.js'));
  publish('4.2.3-3', {'data/file.js':files[core]});
  assert.throws(() => release(dir), /symlinks/);
  publish('4.2.3-3', {'sources.json':files[core], 'licenses/libretro.txt':files[core]});
  assert.deepEqual([...release(dir).routes.keys()], ['/', '/player.js', '/' + core]);
  symlinkSync(dir, join(dir, 'link'));
  assert.throws(() => release(join(dir, 'link') + '/'), /release directory/);
  writeFileSync(join(dir, core), 'different');
  assert.throws(() => release(dir), /checksum/);
});

test('Linux RSS stays separate by process group and omits unavailable observations', () => {
  const processes = [{type:'renderer', id:4}, {type:'renderer', id:5}, {type:'GPU', id:6}];
  assert.deepEqual(rss(processes, () => 'VmRSS:\t123 kB\n'), {rendererRss:246 * 1024, gpuRss:123 * 1024});
  assert.deepEqual(rss(processes, () => { throw Error(); }), {rendererRss:null, gpuRss:null});
});

function session() {
  let clock = 0, x = 128, a = false;
  const schedule = [], heap = {allocations:0, samples:0, frees:0};
  const audio = {state:'running', sampleRate:48000, get currentTime() { return clock / 1000; },
    addEventListener() {}};
  const stats = {direct:true, active:true, epoch:1, appliedEpoch:1};
  const c = {AL:{currentCtx:{audioCtx:audio}}, presentation:{stats},
    _DolphinWeb_SyncField:() => 1, _GetLastLoadedCheckpointGeneration:() => 2,
    dolphinRegions:() => ({state:'ready', chained:clock, modules:12}),
    _GetCoreTicksHigh:() => Math.floor(clock * 486000 / 2**32),
    _GetCoreTicksLow:() => clock * 486000,
    UTF8ToString:s => s,
    _DolphinWeb_AudioStats:() => JSON.stringify({submitted:clock * 48, resets:0, suspended:0, rejected:0, restarts:0}),
    _GetVideoStats:() => ' buttons:' + (a ? '100' : '0') + ' stick:' + x + ',128 ',
    _malloc(size) { assert.equal(size, 12); ++heap.allocations; return 8; },
    _DolphinWeb_HeapStats(ptr, words) {
      assert.equal(ptr, 8);
      assert.equal(words, 3);
      this.HEAPU32.set([400 + ++heap.samples, 200, 900], ptr / 4);
      return 3;
    },
    _free(ptr) { assert.equal(ptr, 8); ++heap.frees; },
    HEAPU8:{byteLength:1024}, HEAPU32:new Uint32Array(256)
  };
  const controls = new Map();
  const gameManager = {simulateInput(port, button, value) {
    assert.equal(port, 0);
    controls.set(button, value);
    a = !!controls.get(8);
    x = controls.get(16) ? 229 : controls.get(17) ? 27 : 128;
  }};
  const win = {EJS_emulator:{Module:c, gameManager, started:true, canvas:{isConnected:true}},
    enduranceCoverage:audioCoverage, scheduledAudio:() => schedule};
  const page = {window:win, document:{addEventListener() {}}, performance:{now:() => clock},
    getComputedStyle:() => ({visibility:'visible'}),
    OffscreenCanvas:class {
      getContext() {
        return {drawImage() {}, getImageData:() => ({data:new Uint8Array(32).fill((clock / 1000 % 2) * 255)})};
      }
    },
    setTimeout(done, ms) {
      const at = clock / 1000;
      clock += ms;
      schedule.push({queued:at, at, end:clock / 1000 + 0.1, signal:true});
      done();
    }
  };
  const initial = runInNewContext('(' + startGameplay + ')(60)', page);
  return {c, win, stats, initial, schedule, heap};
}

test('continuous 1800 s, alternating SI sticks, real clock rollover and bounded audio retention', async () => {
  const {initial, win, schedule, heap} = session();
  assert.equal(initial.modules, 12);
  const rows = [];
  for (let i = 0; i < 60; ++i) {
    const row = await win.enduranceWindow(i);
    assert.equal(row.wallSeconds, (i + 1) * 30);
    assert.equal(row.input.x, i % 2 ? 27 : 229);
    assert.equal(row.audio.uncoveredMs, 0);
    assert.equal(schedule.length, 1);
    rows.push({...row, memory:{...row.memory, jsUsed:i}});
  }
  const result = summarize(rows);
  assert.deepEqual(result.failures, []);
  assert.equal(result.changedSamples, 1799);
  assert.equal(result.seconds, 1800);
  assert.equal(result.speedPercent, 100);
  assert.deepEqual(result.memory.jsUsed, {first:0, last:59, peak:59});
  assert.deepEqual(heap, {allocations:1, samples:61, frees:1});
  assert.deepEqual({...initial.memory}, {wasmAllocated:401, wasmFree:200, wasmTop:900});
  assert.deepEqual(result.memory.wasmAllocated, {first:402, last:461, peak:461});
  rows[0].video.changes = 0;
  rows[1].audio.nonSilent = 0;
  rows[2].input.a = false;
  rows[3].chained = 0;
  assert.deepEqual(summarize(rows).failures, [
    {key:'progress', windows:[4]}, {key:'input', windows:[3]},
    {key:'display', windows:[1]}, {key:'audio', windows:[2]}
  ]);
});

test('another restore, suspended sound or lost compiler readiness invalidates the session', async () => {
  for (const disturb of [
    ({stats}) => ++stats.epoch,
    ({c}) => c._GetLastLoadedCheckpointGeneration = () => 3,
    ({c}) => c.AL.currentCtx.audioCtx.state = 'suspended',
    ({c}) => c.dolphinRegions = () => ({state:'fallback'})
  ]) {
    const s = session();
    disturb(s);
    await assert.rejects(s.win.enduranceWindow(0), /continuity|regions/);
  }
});

test('a failed fence preserves the thrown signal, stops on first failure and never reenters the core', async () => {
  const {win, c, heap} = session();
  let calls = 0;
  c._GetLastLoadedCheckpointGeneration = () => { ++calls; throw 'unwind'; };
  await assert.rejects(win.enduranceWindow(0), /\[endurance:checkpoint-fence\] unwind/);
  assert.equal(calls, 1);
  assert.deepEqual(heap, {allocations:1, samples:1, frees:0});
  const broken = session();
  broken.c._DolphinWeb_HeapStats = () => 0;
  await assert.rejects(broken.win.enduranceWindow(0), /\[endurance:heap\] Error: Missing/);
});

test('failure details preserve late pthread signals and bounded code frames without copying content', () => {
  const page = new EventEmitter(), events = [];
  observeFailures(page, events);
  const host = failureSignal(Error('page.evaluate: [endurance:checkpoint-fence] unwind'));
  assert.equal(host.kind, 'unwind');
  assert.equal(host.operation, 'checkpoint-fence');
  assert.equal(failureSignal('RuntimeError: Aborted(OOM). Build with -sASSERTIONS').kind, 'aborted(oom)');
  page.emit('console', {text:() => 'arbitrary private content'});
  assert.equal(events.length, 0);
  page.emit('console', {text:() => 'worker sent an error! blob:private:1: RuntimeError: unreachable'});
  page.emit('pageerror', {stack:'RuntimeError: memory access out of bounds in private' +
    '\n at wasm://wasm/abc123:wasm-function[314]:0xf00'.repeat(15)});
  for (let i = 0; i < 12; ++i) page.emit('pageerror', Error('private'));
  assert.equal(events.length, 8);
  assert.equal(events[0].kind, 'unreachable');
  assert.equal(events[1].kind, 'memory access out of bounds');
  assert.deepEqual(events[1].frames[0], {module:'abc123', fn:314, offset:'0xf00'});
  assert.equal(events[1].frames.length, 10);
  assert.ok(!JSON.stringify(events).includes('private'));
});
