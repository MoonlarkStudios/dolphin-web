import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { modules, read } from '../scripts/host-sources.mjs';
import { inspectRetroArch } from '../scripts/emulatorjs.mjs';
import { guestAssets } from './guest.mjs';

const out = 'emulatorjs-build/';
const gpu = out + 'dolphin-webgpu/';

test('the staged renderer and replay dependencies match the selected build', () => {
  const expected = Buffer.concat([readFileSync(out + 'replay-base.js'), Buffer.from('\n'),
    readFileSync('emulatorjs/gpu-worker.js')]);
  assert.ok(readFileSync(gpu + 'replay.js').equals(expected), 'Rebuild the WebGPU replay worker');
  assert.ok(readFileSync(gpu + 'host.js').equals(readFileSync('emulatorjs/gpu.js')), 'Rebuild the GPU host');
  for (const path of modules) {
    if (path !== 'src/upstream-discio-worker.js')
      assert.ok(readFileSync(gpu + path.slice('src/'.length)).equals(read(path)), path);
  }
});

test('direct replay paces early frames on a faster display and forgets cadence on restore', async () => {
  const {createGamePacer} = await import('../' + gpu + 'wgpu-game-pacer.js');
  const pacer = createGamePacer();
  const messages = [];
  const worker = {
    self:{addEventListener() {}, postMessage:m => messages.push(m.type)},
    createWebGpuPresenter:async () => ({device:{features:new Set(), addEventListener() {}}}),
    wgpuVsync:{waiting:0}, wgpuNewFrames:{reset() {}}, wgpuGamePacer:pacer,
    wgpuPresentGamePace:false, wgpuPresentPaceStats:false
  };
  runInNewContext(readFileSync('emulatorjs/gpu-worker.js', 'utf8'), worker);
  await worker.self.onmessage({data:{type:'init', canvas:{}, memory:new SharedArrayBuffer(16)}});
  assert.deepEqual(messages, ['ready']);
  assert.ok(worker.wgpuPresentGamePace && worker.wgpuPresentPaceStats);
  const refresh = 1000 / 120;
  for (let i = 0; i < 60; ++i) pacer.stamp(i * 2 * refresh);
  const now = 120 * refresh;
  pacer.shown({at:now}, now, refresh);
  assert.equal(pacer.due({}, now + refresh, refresh), 'early');
  assert.equal(pacer.due({}, now + 2 * refresh, refresh), 'due');
  await worker.self.onmessage({data:{type:'restore', epoch:1}});
  assert.equal(pacer.period, null);
  assert.equal(pacer.due({}, now + refresh, refresh), 'unpaced');
});

test('each instrumented binary has a verified package and stays out of the regular player', async () => {
  guestAssets({linked:false});
  guestAssets({linked:true, trace:true, sampleCpu:true});
  const guest = out + 'guest/';
  await inspectRetroArch(guest + 'dolphin-thread-wasm.data', guest);
  for (const [dir, name] of [[out, 'dolphin_libretro.wasm'], ['dist/cores/dolphin/', 'dolphin-core-upstream.wasm']])
    assert.ok(!readFileSync(guest + name).equals(readFileSync(dir + name)), 'Unexpected identical binary ' + name);
});

test('only guest builds carry field timing marks and only the linked probe can mark resumes', () => {
  const guest = out + 'guest/';
  for (const script of [out + 'dolphin_libretro.js', 'libretro-build/runtime/dolphin_libretro.js',
      'dist/cores/dolphin/dolphin-core-upstream.js']) {
    assert.doesNotMatch(readFileSync(script, 'utf8'), /dolphin\.(field|break|resume|enter)\.|dolphinGuestTrace/, script);
  }
  const linked = readFileSync(guest + 'dolphin_libretro.js', 'utf8');
  const standalone = readFileSync(guest + 'dolphin-core-upstream.js', 'utf8');
  for (const source of [linked, standalone]) assert.match(source, /dolphin\.field\./);
  for (const marker of [/dolphin\.resume\./, /dolphin\.enter\./]) {
    assert.match(linked, marker);
    assert.doesNotMatch(standalone, marker);
  }
});
