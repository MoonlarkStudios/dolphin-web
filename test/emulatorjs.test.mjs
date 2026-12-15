import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { gameManagerBindings } from '../scripts/emulatorjs.mjs';

const post = readFileSync('emulatorjs/startup.js', 'utf8');

function fixture(loaded = true, worker = false, drain = true) {
  const events = [];
  const boot = Promise.withResolvers();
  const scope = {
    clearInterval,
    document: {addEventListener() {}, removeEventListener() {}},
    EJS_dolphinWebGPU: {worker},
    EJS_Runtime: async () => ({
      _DolphinWeb_Loop(command) { events.push(['fence', 'start', 'clock'][command]); return 1; },
      _DolphinWeb_ClearAudio() { events.push('clear'); },
      _DolphinWeb_SyncField() { events.push('sync'); return Number(drain); },
      cwrap: name => value => { events.push([name, value]); return value; },
      callMain(args) { events.push(args[0]); return boot.promise; },
      _DolphinWeb_BindFrontend() { return 1; },
      _DolphinWeb_Ready() { return loaded; },
      _retro_serialize_size() { return 0; },
      pauseMainLoop() { events.push('pause'); },
      resumeMainLoop() { events.push('resume'); }
    })
  };
  runInNewContext(post, scope);
  return { events, boot, runtime: scope.EJS_Runtime() };
}

test('the threaded package holds EmulatorJS resume until JSPI boot finishes', async () => {
  const { events, boot, runtime } = fixture();
  const core = await runtime;
  const ready = core.callMain(['/disc.rvz']);
  assert.equal(ready, core.dolphinReady);
  core.resumeMainLoop();
  core.resumeMainLoop();
  assert.deepEqual(events, ['/disc.rvz', 'pause']);
  boot.resolve(0);
  assert.equal(await ready, 0);
  core.pauseMainLoop();
  core.resumeMainLoop();
  assert.deepEqual(events, ['/disc.rvz', 'pause', 'resume', 'pause', 'clear', 'resume']);
});

test('a pending pause wins over an early resume, and a rejected boot never resumes', async () => {
  for (const fail of [false, true]) {
    const { events, boot, runtime } = fixture();
    const core = await runtime;
    const ready = core.callMain(['/disc.iso']);
    core.resumeMainLoop();
    if (fail) {
      boot.reject(Error('boot failed'));
      await assert.rejects(ready, /boot failed/);
      core.resumeMainLoop();
    } else {
      core.pauseMainLoop();
      boot.resolve(0);
      await ready;
    }
    assert.ok(!events.includes('resume'));
  }
});

test('RetroArch returning without a loaded game keeps the loop stopped', async () => {
  for (const [exit, loaded] of [[0, false], [1, true]]) {
    const { events, boot, runtime } = fixture(loaded);
    const core = await runtime;
    const ready = core.callMain(['/bad.iso']);
    core.resumeMainLoop();
    boot.resolve(exit);
    await assert.rejects(ready, /could not load/);
    core.resumeMainLoop();
    assert.deepEqual(events, ['/bad.iso', 'pause']);
  }
});

test('a lost renderer cancels suspended boot and ignores late completion', async () => {
  const {events, boot, runtime} = fixture(true, true);
  const core = await runtime;
  core.PThread = {terminateAllThreads() { events.push('retire'); }};
  const ready = core.callMain(['/disc.iso']);
  core.resumeMainLoop();
  core.retireDolphin();
  await assert.rejects(ready, /retired/);
  boot.resolve(0);
  core.resumeMainLoop();
  assert.deepEqual(events, ['/disc.iso', 'pause', 'pause', 'retire']);
});

test('the Emscripten factory in a pthread worker is left alone', () => {
  const factory = () => {};
  const scope = {EJS_Runtime: factory};
  runInNewContext(post, scope);
  assert.equal(scope.EJS_Runtime, factory);
});

test('worker starts without save support and fences GameManager, diagnostics and browser pause', async () => {
  const {events, boot, runtime} = fixture(undefined, true);
  const core = await runtime;
  const call = core.cwrap('load_state');
  const ready = core.callMain(['/disc.iso']);
  core.resumeMainLoop();
  assert.deepEqual(events, ['/disc.iso', 'pause']);
  boot.resolve(0);
  await ready;
  core.cwrap('simulate_input')(1);
  assert.equal(call('game.state'), 'game.state');
  assert.equal(core._DolphinWeb_SyncField(), 1);
  core.cwrap('toggleMainLoop')(0);
  core.cwrap('toggleMainLoop')(1);
  core.pauseMainLoop();
  assert.deepEqual(events, ['/disc.iso', 'pause', 'start', 'resume', ['simulate_input', 1], 'fence', ['load_state', 'game.state'],
    'fence', 'sync', 'fence', 'sync', 'clear', 'clock', ['toggleMainLoop', 0],
    'fence', ['toggleMainLoop', 1], 'pause', 'fence', 'sync', 'clear', 'clock']);
});

test('worker refuses pause when the pending guest fields cannot drain', async () => {
  const {events, boot, runtime} = fixture(undefined, true, false);
  const core = await runtime;
  const ready = core.callMain([]);
  boot.resolve(0);
  await ready;
  assert.throws(() => core.cwrap('toggleMainLoop')(0), /failed to pause/);
  assert.deepEqual(events.slice(-2), ['fence', 'sync']);
});

test('terminal GPU loss never fences or restarts the failed worker', async () => {
  const {events, boot, runtime} = fixture(undefined, true);
  const core = await runtime;
  const ready = core.callMain(['/disc.iso']);
  boot.resolve(0);
  await ready;
  const toggle = core.cwrap('toggleMainLoop');
  core.PThread = {terminateAllThreads() { events.push('retire'); }};
  core._DolphinWeb_Loop = () => { throw Error('Unexpected fence'); };
  core.retireDolphin();
  core.retireDolphin();
  core.resumeMainLoop();
  toggle(1);
  assert.throws(() => core.callMain([]), /retired/);
  assert.deepEqual(events.slice(-3), ['start', 'pause', 'retire']);
});

test('worker failures prevent resume and unsafe access to a running core', async () => {
  for (const start of [false, true]) {
    const {events, boot, runtime} = fixture(undefined, true);
    const core = await runtime;
    core._DolphinWeb_Loop = begin => Number(start && begin);
    core.PThread = {terminateAllThreads() { events.push('retire'); }};
    core.presentation = {stop() { events.push('stop'); }};
    core.AL = {currentCtx:{audioCtx:{async close() { events.push('close'); }}}};
    const ready = core.callMain([]);
    core.resumeMainLoop();
    boot.resolve(0);
    if (!start) {
      await assert.rejects(ready, /Could not start/);
      assert.deepEqual(events.slice(-3), ['retire', 'stop', 'close']);
      assert.ok(!events.includes('resume'));
    } else {
      await ready;
      assert.throws(() => core.cwrap('load_state')('game.state'), /did not finish/);
      assert.equal(events.at(-1), 'pause');
    }
  }
});

test('GameManager inspection reads all cwrap functions and rejects empty input', () => {
  const source = 'this.Module.cwrap("load_state", "number", []); this.Module.cwrap("get_disk_count", "number", [])';
  assert.deepEqual(gameManagerBindings(source), ['load_state', 'get_disk_count']);
  assert.throws(() => gameManagerBindings(''), /No GameManager/);
});
