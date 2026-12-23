import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import './join/emit.mjs';
import { fixture } from './build-fixture.mjs';

function buildFixture(t, name, flags = []) {
  const exe = join(fixture(t), basename(name));
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', ...flags, 'test/' + name + '.cpp', '-o', exe]);
  return exe;
}

function runFixture(t, name, flags) {
  execFileSync(buildFixture(t, name, flags));
}

test('C frontend drives real engine commands against a fake guest', async t => {
  const dir = fixture(t);
  const client = join(dir, 'engine-client.o');
  mkdirSync(join(dir, 'emscripten'));
  writeFileSync(join(dir, 'emscripten/emscripten.h'), '#define EMSCRIPTEN_KEEPALIVE\n');
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-c', 'test/engine-client.c', '-o', client]);
  const exe = buildFixture(t, 'engine', ['-I', dir, 'engine/engine.cpp', 'browser/bindings.cpp', client]);
  for (const mode of ['timeout', 'failed-stop']) {
    await t.test(mode, child => execFileSync(exe, [join(fixture(child), 'state.sav'), mode]));
  }
});

test('adapter handles late control and both GameCube gates', t => runFixture(t, 'adapter'));
test('WebGPU command slots retain descriptors until consumed, including across wrap',
  t => runFixture(t, 'webgpu-command-slot'));
test('mixer distinguishes fresh input, rewinds and stale slots across restores',
  t => runFixture(t, 'mixer-provenance', ['-pthread']));
test('guest audio stages preserve slice progress and exclude other threads',
  t => runFixture(t, 'audio-guest', ['-pthread']));
test('audio probe separates guest production, padding and partial frontend acceptance across restores',
  t => runFixture(t, 'audio-production'));
test('worker audio advances only fresh input between admission slices',
  t => runFixture(t, 'worker-service'));
test('the delivery probe tracks bounded refill against the next field grant',
  t => runFixture(t, 'worker-service', ['-DDOLPHIN_AUDIO_PRODUCTION']));
test('field control drains both slots and fences guest stops before resuming',
  t => runFixture(t, 'field-control', ['-pthread']));
test('XFB scanouts bracket queued copies across swap boundaries', t => runFixture(t, 'guest-xfb'));
test('VI events retain CPU order across the warmup scanout', t => runFixture(t, 'guest-vi'));
test('JIT emission counts stay on the guest thread and retain large totals',
  t => runFixture(t, 'guest-emission', ['-pthread']));
test('block transitions exclude misses and preserve guest thread ownership',
  t => runFixture(t, 'guest-dispatch', ['-pthread']));
test('guest FIFO waits share a bounded budget across idle calls', t => runFixture(t, 'guest-sync'));
test('GPU read disable allows only a bounded catch-up for queued bursts',
  t => runFixture(t, 'fifo-read-disable'));
test('region transitions classify bounded MEM1 reads and conserve hits', t => runFixture(t, 'guest-transitions'));
test('region returns distinguish XER guards, projected and executed rfi', t => runFixture(t, 'guest-returns'));
test('terminal rfi separates inline, helper and interpreter returns', t => runFixture(t, 'guest-rfi'));
test('unmatched returns distinguish live targets, CPU readiness and link proxies', t => runFixture(t, 'guest-unmatched'));
test('bounded continuations honor CPU stops, service requests and diagnostics', t => runFixture(t, 'guest-continuation'));
test('block census separates warmup, execution counts and emitter threads',
  t => runFixture(t, 'guest-census', ['-pthread']));
test('browser clocks absorb jitter and adapt audio demand during late fields', t => runFixture(t, 'pacing'));
test('desktop checkpoint offsets and guest input replay', t => runFixture(t, 'guest-replay'));
test('four-block training bounds and ranks eligible paths', t => runFixture(t, 'join/select'));
test('four-block capture, install failures and restore stay bounded', t => runFixture(t, 'join/session'));
test('joined execution isolates nested calls and rejects invalid exits', t => {
  const exe = buildFixture(t, 'join/run', ['-pthread']);
  execFileSync(exe);
  for (const mode of ['orphan', 'identity', 'reentry', 'overflow', 'resume', 'early', 'halt', 'stop', 'unknown'])
    assert.equal(spawnSync(exe, [mode]).status, 91, mode);
});

function openalFixture(t) {
  const dir = fixture(t);
  mkdirSync(join(dir, 'emscripten'));
  writeFileSync(join(dir, 'emscripten/emscripten.h'), '// Emulated by openal-fixture.h\n');
  return dir;
}

test('OpenAL handles partial packets, suspension under pressure and recovery', t => {
  const dir = openalFixture(t);
  for (const flags of [[], ['-DDOLPHIN_GUEST_REFILL'], ['-DDOLPHIN_GUEST_SERVICE'],
    ['-DDOLPHIN_GUEST_REFILL', '-DDOLPHIN_GUEST_SERVICE']]) {
    const exe = join(dir, flags.length ? 'probe' : 'openal');
    execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, '-I', dir, 'test/openal.c', '-o', exe]);
    execFileSync(exe);
  }
});
test('an early worker pull is charged once before fitting actual OpenAL slots',
  t => {
    const dir = openalFixture(t);
    for (const flags of [['-DDOLPHIN_GUEST_REFILL'], ['-DDOLPHIN_AUDIO_PRODUCTION']])
      runFixture(t, 'worker-openal', ['-I', dir, ...flags]);
  });
