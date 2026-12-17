import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { modules, read } from '../scripts/host-sources.mjs';
import { inspectRetroArch } from '../scripts/emulatorjs.mjs';
import { dispatchVariants, guestAssets, guestVariant } from './guest.mjs';
import { packagedVariants, workerRegions } from '../scripts/guest-variants.mjs';

const out = 'emulatorjs-build/';
const gpu = out + 'dolphin-webgpu/';

test('the staged renderer and replay dependencies match the selected build', () => {
  const expected = Buffer.concat([readFileSync(out + 'replay-base.js'), Buffer.from('\n'),
    readFileSync('emulatorjs/gpu-worker.js')]);
  assert.ok(readFileSync(gpu + 'replay.js').equals(expected), 'Rebuild the WebGPU replay worker');
  assert.ok(readFileSync(gpu + 'host.js').equals(readFileSync('emulatorjs/gpu.js')), 'Rebuild the GPU host');
  for (const path of modules) {
    if (path === 'src/upstream-discio-worker.js') continue;
    const name = path.slice('src/'.length);
    const dependency = name === 'wgpu-stale-present.js' ? readFileSync(out + name) : read(path);
    assert.ok(readFileSync(gpu + name).equals(dependency), path);
  }
});

test('a retired backbuffer stays valid through delayed presents and texture ID reuse', async () => {
  const {createStalePresentDetector} = await import('../' + gpu + 'wgpu-stale-present.js');
  const detector = createStalePresentDetector();
  detector.created(7);
  detector.destroyed(7, 7);
  detector.created(7); // A new resource, not the one whose backbuffer is pending.
  assert.equal(detector.present(7, 1), false);
  assert.equal(detector.present(7, 1), false);
  detector.wrote(7);
  assert.equal(detector.present(7, 2), true);
  detector.destroyed(7, 7);
  detector.created(7);
  assert.equal(detector.present(7, 3), true);
  assert.equal(detector.present(7, 4, 1), false);
  detector.newBackbuffer();
  assert.equal(detector.present(7, 5, 1), false);
  detector.destroyed(7, 7);
  assert.equal(detector.present(7, 6, 1), true);
  assert.equal(detector.stale, 3);
});

test('stale detection retains only live textures and the last backbuffer', async () => {
  const {createStalePresentDetector} = await import('../' + gpu + 'wgpu-stale-present.js');
  // Observe the staged detector's storage without production instrumentation.
  const maps = [];
  class ObservedMap extends Map {
    constructor() { super(); maps.push(this); }
  }
  const detector = runInNewContext('(' + createStalePresentDetector + ')()', {Map:ObservedMap});
  detector.created(1);
  detector.present(1, 1);
  for (let id = 2; id <= 10000; id++) {
    detector.created(id);
    detector.newBackbuffer();
    detector.present(id, id);
    detector.destroyed(id, id);
    detector.created(id + 10000);
    detector.destroyed(id + 10000, id);
  }
  assert.deepEqual(maps.map(map => map.size), [2, 2]);
  detector.newBackbuffer();
  assert.equal(detector.present(1, 10001), true);
  detector.destroyed(1, 1);
  detector.newBackbuffer();
  assert.deepEqual(maps.map(map => map.size), [0, 0]);
});

test('direct replay paces early frames on a faster display and forgets cadence on restore', async () => {
  const {createGamePacer} = await import('../' + gpu + 'wgpu-game-pacer.js');
  const pacer = createGamePacer();
  const messages = [];
  const worker = {
    self:{addEventListener() {}, postMessage:m => {
      if (m.type === 'restore-applied') {
        assert.equal(m.epoch, 1);
        assert.equal(pacer.period, null);
      }
      messages.push(m.type);
    }},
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
  assert.deepEqual(messages, ['ready', 'restore-applied']);
  assert.equal(pacer.period, null);
  assert.equal(pacer.due({}, now + refresh, refresh), 'unpaced');
});

test('each instrumented binary has a verified package and stays out of the regular player', async () => {
  guestAssets({linked:false, trace:true, sampleCpu:true});
  guestAssets({linked:true, trace:true, sampleCpu:true});
  const guest = out + 'guest/';
  await inspectRetroArch(guest + 'dolphin-thread-wasm.data', guest);
  const production = readFileSync(out + 'dolphin_libretro.wasm');
  const baseline = readFileSync(guest + 'dolphin_libretro.wasm');
  assert.ok(!baseline.equals(production), 'Linked guest matches production');
  const standalone = readFileSync(guest + 'dolphin-core-upstream.wasm');
  assert.ok(!standalone.equals(readFileSync('dist/cores/dolphin/dolphin-core-upstream.wasm')),
    'Standalone guest matches production');
  // A normal profile build has no optional archives in its manifest. Old
  // files left by a prior dispatch build must never opt the runner in.
  const manifest = JSON.parse(readFileSync(guest + 'digests.json'));
  const includes = variant => Object.keys(manifest).some(name => name.startsWith(variant.folder));
  const enabled = packagedVariants(manifest);
  for (const [, variant] of enabled) {
    guestAssets({linked:false, trace:true, sampleCpu:true, variant});
    const path = guest + variant.folder + 'dolphin-core-upstream';
    const script = readFileSync(path + '.js', 'utf8');
    assert.match(script, /dolphin\.field\./);
    assert.doesNotMatch(script, /dolphin\.(resume|enter)\.|\.transitions\s*=/);
  }
  if (enabled.length)
    execFileSync(process.execPath, ['test/guest-oracle.mjs', ...enabled.map(([name]) => name)], {stdio:'inherit'});
  if (workerRegions.some(name => includes({folder:name + '/'}))) {
    const binaries = [production, baseline];
    const variants = [...workerRegions];
    if (includes({folder:'region-service/'})) variants.push('region-service');
    for (const name of variants) {
      const service = name === 'region-service';
      const variant = guestVariant(service ? 'region-rfi' : name,
        {guest:true, targets:['emulatorjs-worker'], control:'sync-idle'});
      if (service) variant.folder = 'region-service/';
      guestAssets({linked:true, trace:true, variant, regions:'on'});
      const dir = guest + variant.folder;
      await inspectRetroArch(dir + 'dolphin-thread-wasm.data', dir, service);
      const binary = readFileSync(dir + 'dolphin_libretro.wasm');
      assert.ok(binaries.every(previous => !binary.equals(previous)), name);
      binaries.push(binary);
      const script = readFileSync(dir + 'dolphin_libretro.js', 'utf8');
      for (const key of ['dolphin.resume.', 'dolphin.field.', 'dolphinPictures', 'dolphinPictureTrace',
        'dolphinSyncOnSkipIdle', '_DolphinWeb_AotQueueRegion', '_DolphinWeb_JitSetRegionsEnabled',
        '_DolphinGuestRefill'])
        assert.ok(script.includes(key), key);
      assert.ok(!script.includes('dolphin.admit.'), 'Unexpected direct worker timer');
      assert.equal(script.includes('dolphinRegions.continuation'), Boolean(variant.continuation));
    }
  }
  if ([...dispatchVariants.values()].some(includes)) {
    const binaries = [production, baseline];
    for (const [control, variant] of dispatchVariants) {
      guestAssets({linked:true, trace:true, sampleCpu:true, variant});
      const dir = guest + variant.folder;
      await inspectRetroArch(dir + 'dolphin-thread-wasm.data', dir);
      const binary = readFileSync(dir + 'dolphin_libretro.wasm');
      assert.ok(binaries.every(previous => !binary.equals(previous)), control);
      binaries.push(binary);
      const script = readFileSync(dir + 'dolphin_libretro.js', 'utf8');
      assert.equal(/\.transitions\s*=/.test(script), control === 'count-transitions', control);
    }
  }
});

test('only guest builds carry field timing marks and only the linked probe can mark resumes', () => {
  const guest = out + 'guest/';
  for (const script of [out + 'dolphin_libretro.js', 'libretro-build/runtime/dolphin_libretro.js',
      'dist/cores/dolphin/dolphin-core-upstream.js']) {
    assert.doesNotMatch(readFileSync(script, 'utf8'),
      /dolphin\.(field|break|resume|enter)\.|dolphinGuestTrace|_DolphinGuest(?:Refill|Service)/, script);
  }
  const linked = readFileSync(guest + 'dolphin_libretro.js', 'utf8');
  const standalone = readFileSync(guest + 'dolphin-core-upstream.js', 'utf8');
  for (const source of [linked, standalone]) {
    assert.doesNotMatch(source, /_DolphinGuestRefill/);
    assert.match(source, /dolphin\.field\./);
    assert.doesNotMatch(source, /\.transitions\s*=/);
  }
  for (const marker of [/dolphin\.resume\./, /dolphin\.enter\./]) {
    assert.match(linked, marker);
    assert.doesNotMatch(standalone, marker);
  }
});
