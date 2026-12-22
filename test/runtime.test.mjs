import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifyDisc, readDiscHeader } from '../dist/disc.js';
import { session } from '../dist/session.js';
import { inspectBindings, libretroApi } from '../scripts/emulatorjs.mjs';

function disc(ext, magic = 0xc2339f3d) {
  const data = new DataView(new ArrayBuffer(128));
  const off = ext.toLowerCase() === 'rvz' ? 88 : 0;
  if (off) data.setUint32(0, 0x52565a01);
  new Uint8Array(data.buffer, off, 6).set(new TextEncoder().encode('TEST01'));
  data.setUint32(off + (magic === 0x5d1c9ea3 ? 24 : 28), magic);
  const file = new File([data.buffer], 'sample.' + ext);
  file.arrayBuffer = () => assert.fail('Must not allocate the entire disc');
  return file;
}

test('GameCube ISO, GCM and RVZ read only the embedded header', async () => {
  for (const ext of ['iso', 'gcm', 'RVZ']) assert.equal(await identifyDisc(disc(ext)), 'TEST01');
});

test('EmulatorJS state keys survive renames and separate games, discs and revisions', async () => {
  for (const ext of ['iso', 'gcm', 'rvz']) {
    const media = disc(ext);
    const { fileName } = await readDiscHeader(media);
    assert.equal(fileName, 'gc-5445535430310000.' + ext);
    const renamed = new File([media], 'other.' + ext.toUpperCase());
    assert.equal((await readDiscHeader(renamed)).fileName, fileName);
    const keys = new Set([fileName]);
    for (const index of [0, 5, 6, 7]) {
      const data = new Uint8Array(await renamed.arrayBuffer());
      data[(ext === 'rvz' ? 88 : 0) + index] = 0x2f;
      const other = new File([data], renamed.name);
      keys.add((await readDiscHeader(other)).fileName);
    }
    assert.equal(keys.size, 5);
  }
});

test('bad headers, Wii discs and unrelated formats are rejected before boot', async () => {
  await assert.rejects(identifyDisc(disc('zip')), /ISO/);
  await assert.rejects(identifyDisc(new File(['abc'], 'short.iso')), /truncated/);
  await assert.rejects(identifyDisc(new File([disc('iso')], 'fake.rvz')), /Invalid/);
  await assert.rejects(identifyDisc(disc('iso', 0)), /GameCube/);
  for (const ext of ['iso', 'rvz']) await assert.rejects(identifyDisc(disc(ext, 0x5d1c9ea3)), /Wii/);
});

function fake(engine, release = () => {}) {
  return session(engine, release, 'TEST01', 'webgpu', 'session');
}

test('pause and resume are ordered, idempotent and wait for the worker', async () => {
  const calls = [];
  const game = fake({ pause: async () => calls.push('pause'), resume: async () => calls.push('resume') });
  const pending = [game.pause(), game.pause(), game.resume(), game.resume()];
  assert.equal(game.state, 'running');
  await Promise.all(pending);
  assert.deepEqual(calls, ['pause', 'resume']);
  assert.equal(game.state, 'running');
});

test('a refused command does not poison the next command or report success', async () => {
  const game = fake({ pause: async () => { throw Error('refused'); }, save: async () => false });
  await assert.rejects(game.pause(), /refused/);
  assert.equal(game.state, 'running');
  assert.equal(await game.save(1), false);
});

test('invalid ports, slots and empty states never reach the engine', async () => {
  const game = fake({});
  for (const bad of [NaN, -1, 4, 1.1]) assert.throws(() => game.setPad(bad, {}), RangeError);
  for (const bad of [-1, 0, 1.2, 10]) {
    await assert.rejects(game.save(bad), RangeError);
    await assert.rejects(game.load(bad), RangeError);
  }
  await assert.rejects(game.importState(new ArrayBuffer(0)), /Empty/);
});

test('import preserves caller ownership when the worker transfers the buffer', async () => {
  const game = fake({ importState: async b => b.transfer() });
  const bytes = new Uint8Array([1, 2, 3]);
  await game.importState(bytes.buffer);
  assert.deepEqual([...bytes], [1, 2, 3]);
});

test('close waits for queued writes, rejects new requests and always releases once', async () => {
  const calls = [];
  const game = fake({
    async save() { await Promise.resolve(); calls.push('save'); return true; },
    async stop() { calls.push('stop'); throw Error('quota'); }
  }, () => calls.push('release'));
  const save = game.save(1);
  const close = game.close();
  assert.equal(game.close(), close);
  assert.equal(game.state, 'closing');
  assert.throws(() => game.metrics(), /closed/);
  await assert.rejects(game.load(1), /closed/);
  assert.equal(await save, true);
  await assert.rejects(close, /quota/);
  assert.equal(game.state, 'closed');
  assert.deepEqual(calls, ['save', 'stop', 'release']);
});

test('the ABI check resolves minified function exports and rejects dangling bindings', async () => {
  // A single empty WASM function exported as "a".
  const wasm = await WebAssembly.compile(Uint8Array.from([
    0,97,115,109,1,0,0,0, 1,4,1,96,0,0, 3,2,1,0, 7,5,1,1,97,0,0, 10,4,1,2,0,11
  ]));
  for (const name of ['DolphinGuestChainForTest', 'DolphinGuestProfile', 'DolphinWeb_AotTestRam',
    'DolphinWeb_JitOracleRun', 'DolphinWeb_JitRegionStats', 'GameConfigMmuForTest']) {
    const binding = 'Module["_' + name + '"]=wasmExports["a"];';
    assert.throws(() => inspectBindings(wasm, binding, [], false, true), /probe binding/);
    assert.doesNotThrow(() => inspectBindings(wasm, binding));
  }
  const abi = inspectBindings(wasm, 'Module["_BootDisc"]=wasmExports["a"];Module["_retro_run"]=wasmExports["b"];');
  assert.ok(!abi.dolphinMissing.includes('BootDisc'));
  assert.ok(abi.libretroMissing.includes('retro_run'));
  assert.ok(abi.emulatorJsMissing.includes('simulate_input'));
  const select = 'Module["_DolphinGuestService"]=wasmExports["a"];';
  const report = 'Module["_DolphinGuestServiceStats"]=wasmExports["a"];';
  for (const binding of [select, report]) {
    assert.throws(() => inspectBindings(wasm, binding), /service binding/);
    assert.throws(() => inspectBindings(wasm, binding, [], true), /service binding/);
  }
  assert.doesNotThrow(() => inspectBindings(wasm, select + report, [], true));
  const analysis = 'Module["_DolphinWeb_AotAnalysisForTest"]=wasmExports["a"];';
  assert.doesNotThrow(() => inspectBindings(wasm, analysis, [], false, false, true));
  assert.throws(() => inspectBindings(wasm, analysis), /analysis binding/);
  for (const glue of ['', analysis.replace('["a"]', '["missing"]')])
    assert.throws(() => inspectBindings(wasm, glue, [], false, false, true), /analysis binding/);
  assert.throws(() => inspectBindings(wasm, analysis, [], false, true, true), /analysis binding/);
  assert.throws(() => inspectBindings(wasm, select + report + analysis, [], true, false, true), /analysis binding/);
});

test('the Libretro check includes the complete v1 surface, including optional stubs', async () => {
  const wasm = await WebAssembly.compile(Uint8Array.from([0,97,115,109,1,0,0,0]));
  const { libretroMissing } = inspectBindings(wasm, '');
  assert.equal(new Set(libretroApi).size, 25);
  assert.deepEqual(libretroMissing, libretroApi);
  for (const name of ['retro_unserialize', 'retro_cheat_set', 'retro_load_game_special', 'retro_get_memory_data']) {
    assert.ok(libretroMissing.includes(name));
  }
});
