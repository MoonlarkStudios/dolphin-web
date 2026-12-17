import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { fixture } from './build-fixture.mjs';

test('a 72 Hz core can quit on a worker while the browser ticks or pauses', t => {
  const dir = fixture(t);
  mkdirSync(join(dir, 'emscripten'));
  for (const name of ['atomic', 'emscripten', 'threading', 'proxying'])
    writeFileSync(join(dir, 'emscripten', name + '.h'), '// Emulated by browser-loop.c\n');
  const exe = join(dir, 'browser-loop');
  execFileSync('cc', ['-std=c11', '-pthread', '-Wall', '-Wextra', '-Werror',
    '-I', dir, '-Ivendor/libretro-common/include', 'test/browser-loop.c', '-o', exe]);
  execFileSync(exe, [], {timeout:5000});
  execFileSync(exe, ['tick'], {timeout:5000});
});

test('only an uncached, whole, local Dolphin response is handed to MEMFS by reference', async () => {
  const window = {};
  runInNewContext(readFileSync('emulatorjs-build/emulator.js', 'utf8'), {window, File});
  async function writes({core = 'dolphin', gameUrl = 'blob:local', cache = false, archive = false, slice = false} = {}) {
    const ownership = [];
    const frontend = Object.assign(Object.create(window.EmulatorJS.prototype), {
      debug:true, textElem:{}, config:{gameName:'disc.iso', gameUrl, disableDatabases:!cache, disableCue:true},
      getCore:() => core, localization:text => text, toData:() => false,
      downloadFile:async () => ({data:new ArrayBuffer(128), headers:{}}),
      async checkCompression(bytes, message, emit) {
        emit(archive ? 'entry.iso' : '!!notCompressedData', slice ? bytes.subarray(8) : bytes);
      },
      gameManager:{FS:{writeFile(path, data, options) { ownership.push(!!options?.canOwn); }}}
    });
    await frontend.downloadRom();
    return ownership;
  }
  assert.deepEqual(await writes(), [true]);
  for (const options of [{core:'other'}, {gameUrl:'/game.iso'}, {cache:true}, {archive:true}, {slice:true}]) {
    assert.deepEqual(await writes(options), [false]);
  }
});

test('an interrupted vendor fetch can be retried without disturbing an existing checkout', t => {
  const cwd = fixture(t);
  const remote = join(cwd, 'upstream');
  const checkout = join(cwd, 'vendor', 'fixture');
  const env = {...process.env, GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'};
  const git = (...args) => execFileSync('git', args, {cwd, env, encoding:'utf8'}).trim();
  git('init', '-q', remote);
  git('-C', remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'fixture', '--allow-empty');
  const revision = git('-C', remote, 'rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'emulatorjs'));
  copyFileSync('scripts/build-emulatorjs.py', join(cwd, 'scripts/build-emulatorjs.py'));
  writeFileSync(join(cwd, 'emulatorjs/revisions.json'), JSON.stringify({fixture:['local/demo', revision]}));
  const fetch = () => spawnSync('python3', ['scripts/build-emulatorjs.py', '--fetch'], {cwd, env, encoding:'utf8'});
  const failed = fetch();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /git exited/);
  assert.equal(existsSync(checkout), false);
  // The same invocation can now reach a local fixture, with networking still disabled.
  Object.assign(env, {GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:`url.${remote}.insteadOf`,
    GIT_CONFIG_VALUE_0:'https://github.com/local/demo.git'});
  const retry = fetch();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(git('-C', checkout, 'rev-parse', 'HEAD'), revision);
  writeFileSync(join(checkout, 'local'), 'work');
  git('-C', checkout, 'add', 'local');
  assert.match(fetch().stderr, /Unexpected local edits/);
  assert.equal(git('-C', checkout, 'status', '--porcelain'), 'A  local');
});

test('an older archive cannot qualify a new build', t => {
  const cwd = fixture(t);
  const out = join(cwd, 'emulatorjs-build');
  mkdirSync(out);
  mkdirSync(join(cwd, 'vendor/emulatorjs/data/src'), {recursive:true});
  copyFileSync('vendor/emulatorjs/data/src/GameManager.js', join(cwd, 'vendor/emulatorjs/data/src/GameManager.js'));
  copyFileSync('emulatorjs-build/dolphin-thread-wasm.data', join(out, 'dolphin-thread-wasm.data'));
  const inspect = () => spawnSync(process.execPath, [resolve('scripts/emulatorjs.mjs'), '--retroarch'], {cwd, encoding:'utf8'});
  writeFileSync(join(out, 'dolphin_libretro.wasm'), 'different');
  assert.match(inspect().stderr, /Archive does not match .*dolphin_libretro\.wasm/);
  copyFileSync('emulatorjs-build/dolphin_libretro.wasm', join(out, 'dolphin_libretro.wasm'));
  writeFileSync(join(out, 'dolphin_libretro.js'), 'different');
  assert.match(inspect().stderr, /Archive does not match .*dolphin_libretro\.js/);
});

test('even an early checkout failure invalidates the previous guest profile', t => {
  const cwd = fixture(t);
  const guest = join(cwd, 'emulatorjs-build/guest');
  mkdirSync(guest, {recursive:true});
  mkdirSync(join(cwd, 'scripts'));
  mkdirSync(join(cwd, 'emulatorjs'));
  copyFileSync('scripts/build-emulatorjs.py', join(cwd, 'scripts/build-emulatorjs.py'));
  copyFileSync('emulatorjs/revisions.json', join(cwd, 'emulatorjs/revisions.json'));
  writeFileSync(join(guest, 'digests.json'), '{}');
  const result = spawnSync('python3', ['-B', 'scripts/build-emulatorjs.py', '--guest-profile'], {cwd, encoding:'utf8'});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected EmulatorJS/);
  assert.equal(existsSync(join(guest, 'digests.json')), false);
});

test('the staged module worker discovers code through logical mounted volume reads', async t => {
  const {Worker} = await import('node:worker_threads');
  const {pathToFileURL} = await import('node:url');
  const {regionAssets} = await import('../scripts/region-assets.mjs');
  const {planMountedDisc} = await import('../emulatorjs/region-volume.js');
  const folder = fixture(t);
  mkdirSync(join(folder, 'devices'));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  for (const [name, body] of regionAssets()) writeFileSync(join(folder, name), body);
  const source = pathToFileURL(join(folder, 'region-planner.js'));
  const spawn = () => {
    const child = new Worker(new URL('data:text/javascript,' + encodeURIComponent(`
      import {parentPort} from 'node:worker_threads';
      globalThis.self = {postMessage:data => parentPort.postMessage(data)};
      await import(${JSON.stringify(source.href)});
      parentPort.on('message', data => self.onmessage({data}));
    `)));
    const worker = {
      terminate:() => child.terminate(),
      postMessage:(data, transfer) => child.postMessage(data, transfer)
    };
    child.on('message', data => worker.onmessage({data}));
    child.on('error', error => worker.onerror(error));
    return worker;
  };
  // A synthetic disc with a single executable section and two PPC opcodes.
  const image = new Uint8Array(0x5000);
  const words = new DataView(image.buffer);
  image.set(new TextEncoder().encode('TEST01'));
  words.setUint32(0x1c, 0xc2339f3d);
  words.setUint32(0x420, 0x3000);
  words.setUint32(0x424, 0x4000);
  words.setUint32(0x428, 12);
  words.setUint32(0x3000, 0x100);
  words.setUint32(0x3048, 0x80004000);
  words.setUint32(0x3090, 8);
  words.setUint32(0x30e0, 0x80004000);
  words.setUint32(0x3100, 0x38600001);
  words.setUint32(0x3104, 0x4e800020);
  const reads = [];
  const core = {
    HEAPU8:new Uint8Array(0x5000), _GetDataSize:() => image.length, _malloc:() => 64, _free() {},
    _ReadDisc(offset, length, pointer) {
      reads.push([offset,length]);
      this.HEAPU8.set(image.subarray(offset, offset + length), pointer);
      return length;
    }
  };
  const result = await planMountedDisc(core, new AbortController().signal, spawn, 5000);
  assert.ok(result?.discKey && result.plan.modules.length > 0);
  assert.equal(reads.filter(([offset, length]) => offset === 0x3000 && length === 0x108).length, 1);
  assert.ok(reads.every(([_, length]) => length < image.byteLength));
});

test('archive and loader cache key ignore paths and mtimes but track core changes', async t => {
  const {archiveCore} = await import('../scripts/core-archive.mjs');
  function pack(time, payload, mode = 0o644) {
    const directory = fixture(t);
    const out = join(directory, 'core.data');
    for (const file of ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt']) {
      const target = join(directory, file);
      writeFileSync(target, file === 'dolphin_libretro.js' ? payload : file);
      chmodSync(target, mode);
      utimesSync(target, time, time);
    }
    const key = archiveCore(directory, out);
    assert.ok(Number.isSafeInteger(key) && key > 0);
    return {key, bytes:readFileSync(out)};
  }
  const first = pack(1500000000, 'code');
  assert.deepEqual(first, pack(1700000000, 'code', 0o700));
  assert.throws(() => pack(1500000000, process.cwd() + '/private'), /Local path/);
  assert.notEqual(first.key, pack(1500000000, 'other').key);
});
