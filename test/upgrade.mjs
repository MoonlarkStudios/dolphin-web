import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('each instrumented binary has a verified package and stays out of the regular player', async () => {
  guestAssets(false);
  guestAssets(true);
  const guest = out + 'guest/';
  await inspectRetroArch(guest + 'dolphin-thread-wasm.data', guest);
  for (const [dir, name] of [[out, 'dolphin_libretro.wasm'], ['dist/cores/dolphin/', 'dolphin-core-upstream.wasm']])
    assert.ok(!readFileSync(guest + name).equals(readFileSync(dir + name)), 'Unexpected identical binary ' + name);
});
