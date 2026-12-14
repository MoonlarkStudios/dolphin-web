import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { gameManagerBindings } from '../scripts/emulatorjs.mjs';

const post = readFileSync('emulatorjs/startup.js', 'utf8');

function fixture(capacity = 64 * 1024 * 1024) {
  const events = [];
  const boot = Promise.withResolvers();
  const scope = {
    document: {},
    EJS_Runtime: async () => ({
      callMain(args) { events.push(args[0]); return boot.promise; },
      _retro_serialize_size() { return capacity; },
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
  assert.deepEqual(events, ['/disc.rvz', 'pause', 'resume', 'pause', 'resume']);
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
  for (const [exit, capacity] of [[0, 0], [1, 64 * 1024 * 1024]]) {
    const { events, boot, runtime } = fixture(capacity);
    const core = await runtime;
    const ready = core.callMain(['/bad.iso']);
    core.resumeMainLoop();
    boot.resolve(exit);
    await assert.rejects(ready, /could not load/);
    core.resumeMainLoop();
    assert.deepEqual(events, ['/bad.iso', 'pause']);
  }
});

test('the Emscripten factory in a pthread worker is left alone', () => {
  const factory = () => {};
  const scope = {EJS_Runtime: factory};
  runInNewContext(post, scope);
  assert.equal(scope.EJS_Runtime, factory);
});

test('GameManager inspection reads all cwrap functions and rejects empty input', () => {
  const source = 'this.Module.cwrap("load_state", "number", []); this.Module.cwrap("get_disk_count", "number", [])';
  assert.deepEqual(gameManagerBindings(source), ['load_state', 'get_disk_count']);
  assert.throws(() => gameManagerBindings(''), /No GameManager/);
});
