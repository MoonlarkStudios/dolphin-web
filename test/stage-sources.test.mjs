import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The normal unit suite needs neither a Dolphin checkout nor the WebAssembly toolchain.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'dolphin-patches-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const at = (...parts) => join(cwd, ...parts);
  const out = at('emulatorjs-build');
  const patches = at('emulatorjs/patches');
  const source = at('separate-dolphin');
  const env = {...process.env, DOLPHIN_SOURCE:source, TMPDIR:at('scratch')};
  mkdirSync(env.TMPDIR);
  execFileSync('git', ['init', '-q'], {cwd});
  mkdirSync(at('scripts'));
  copyFileSync('scripts/stage_sources.py', at('scripts/stage_sources.py'));
  mkdirSync(patches, {recursive:true});
  const inputs = {};
  for (const file of readdirSync('emulatorjs/patches').filter(f => f.endsWith('.patch'))) {
    const path = readFileSync(join('emulatorjs/patches', file), 'utf8').split('\n')[0].slice(2);
    const [repo, ...parts] = path.split('/');
    const name = parts.at(-1);
    const input = join(repo === 'wasm-dolphin' ? source : at('vendor', repo), ...parts);
    const prefix = name === 'extract7z.js' ? 'preamble=' : '';
    const offset = prefix ? `# Prefix bytes ${prefix.length}\n` : '';
    const original = prefix + 'before\n';
    mkdirSync(dirname(input), {recursive:true});
    writeFileSync(input, original);
    inputs[name] = input;
    const hash = createHash('sha256').update(original).digest('hex');
    writeFileSync(join(patches, file), `# ${path}
# SHA256 ${hash}
${offset}--- a/${name}
+++ b/${name}
@@ -1 +1 @@
-before
+after
`);
  }
  const stage = (...args) => spawnSync('python3', ['-B', 'scripts/stage_sources.py', ...args], {cwd, env, encoding:'utf8'});
  return {out, inputs, patches, stage};
}

test('source checks write nothing and native and browser patches only publish their own files', t => {
  const {out, inputs, stage} = fixture(t);
  const check = stage('check');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(existsSync(out), false);
  const native = stage('native');
  assert.equal(native.status, 0, native.stderr);
  assert.deepEqual(readdirSync(out).sort(), ['emulatorjs_input.c','openal.c','platform_emulatorjs.c','retroarch.c','runloop.c']);
  const browser = stage('browser');
  assert.equal(browser.status, 0, browser.stderr);
  assert.equal(existsSync(join(out, 'replay-base.js')), false);
  const replay = stage('replay');
  assert.equal(replay.status, 0, replay.stderr);
  const guest = stage('guest');
  assert.equal(guest.status, 0, guest.stderr);
  assert.deepEqual(readdirSync(join(out, 'guest')).sort(),
    ['CachedInterpreter.cpp', 'CommandProcessor.cpp', 'Fifo.cpp', 'Mixer.cpp', 'PixelEngine.cpp',
      'SpvTools.cpp', 'VideoInterface.cpp',
      'WebGPUCommandStream.cpp', 'dolphin_web_core.cpp', 'dolphin_web_discio.cpp', 'headers']);
  const verified = stage('verify');
  assert.equal(verified.status, 0, verified.stderr);
  for (const [name, input] of Object.entries(inputs)) {
    const target = name === 'upstream-discio-worker.js' ? 'replay-base.js' : name;
    const prefix = name === 'extract7z.js' ? 'preamble=' : '';
    assert.equal(readFileSync(input, 'utf8'), prefix + 'before\n');
    const dir = name === 'Mixer.h' ? join(out, 'guest/headers/AudioCommon') :
      name === 'Fifo.h' ? join(out, 'guest/headers/VideoCommon') :
      name.endsWith('.cpp') ? join(out, 'guest') : out;
    assert.equal(readFileSync(join(dir, target), 'utf8'), prefix + 'after\n');
  }
  writeFileSync(join(out, 'replay-base.js'), 'previous build');
  assert.match(stage('verify').stderr, /Stale staged file replay-base.js/);
  assert.equal(readFileSync(join(out, 'replay-base.js'), 'utf8'), 'previous build');
});

test('a single group member is reconstructed without using staged files', t => {
  const {out, inputs, stage} = fixture(t);
  const file = 'aot-region-module.js';
  const emit = name => stage('replay','--emit',name);
  assert.equal(emit(file).stdout,'after\n');
  assert.equal(existsSync(out),false);
  for (const name of ['../'+file,'openal.c','no-file.js']) {
    const result = emit(name);
    assert.notEqual(result.status,0);
    assert.equal(result.stdout,'');
  }
  mkdirSync(out);
  writeFileSync(join(out,file),'previous');
  assert.equal(emit(file).stdout,'after\n');
  writeFileSync(inputs[file],'drift');
  const failed = emit(file);
  assert.match(failed.stderr,/Unexpected source.*aot-region-module/);
  assert.equal(failed.stdout,'');
  assert.equal(readFileSync(join(out,file),'utf8'),'previous');
});

test('source drift outside the patched expression blocks the entire group', t => {
  const {out, inputs, stage} = fixture(t);
  writeFileSync(inputs['extract7z.js'], 'Preamble=before\n');
  const result = stage('browser');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unexpected source.*extract7z/);
  assert.equal(existsSync(out), false);
});

test('wrong destinations and stale context leave prior staged outputs untouched', t => {
  const {patches, out, stage} = fixture(t);
  mkdirSync(out);
  const old = join(out, 'runloop.c');
  writeFileSync(old, 'previous');
  const patch = join(patches, 'openal.c.patch');
  const original = readFileSync(patch, 'utf8');
  writeFileSync(patch, original.replace('+++ b/openal.c', '+++ b/other.c'));
  assert.match(stage('native').stderr, /Unexpected patch target/);
  writeFileSync(patch, original.replace('-before', '-stale'));
  const result = stage('native');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /openal.c/);
  assert.deepEqual(readdirSync(out), ['runloop.c']);
  assert.equal(readFileSync(old, 'utf8'), 'previous');
});
