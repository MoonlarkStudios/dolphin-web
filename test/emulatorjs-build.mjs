import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

function runFixture(t, name) {
  const exe = join(fixture(t), name);
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', 'test/' + name + '.cpp', '-o', exe]);
  execFileSync(exe);
}

test('adapter handles late control and both GameCube gates', t => runFixture(t, 'adapter'));
test('browser clocks absorb jitter and adapt audio demand during late fields', t => runFixture(t, 'pacing'));

test('OpenAL handles partial packets, suspension under pressure and recovery', t => {
  const dir = fixture(t);
  mkdirSync(join(dir, 'emscripten'));
  writeFileSync(join(dir, 'emscripten/emscripten.h'), '// Emulated by openal.c\n');
  const exe = join(dir, 'openal');
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', dir, 'test/openal.c', '-o', exe]);
  execFileSync(exe);
});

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

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dolphin-build-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}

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
