import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {fixture} from './build-fixture.mjs';

test('native and WASM agree on every field request, audio pull and queue limit', async t => {
  const dir = fixture(t);
  const native = join(dir, 'pacing');
  const wasm = join(dir, 'pacing.wasm');
  const source = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
  const tools = process.env.WASM_TOOLCHAIN_DIR || join(source, '.tools');
  const clang = resolve(tools, 'emsdk/upstream/bin/clang');
  const flags = ['-std=c11', '-O3', '-Wall', '-Wextra', '-Werror', 'test/pacing-replay.c'];
  execFileSync('cc', [...flags, '-o', native]);
  // Use the port's compiler without the Emscripten startup code or libc.
  execFileSync(clang, ['--target=wasm32-unknown-emscripten', '-ffreestanding', '-nostdlib',
    ...flags, '-Wl,--no-entry,--export=replay', '-o', wasm]);
  const expected = execFileSync(native, {encoding:'utf8'}).trimEnd().split('\n');
  assert.equal(expected.length, 18000);
  const module = await WebAssembly.compile(readFileSync(wasm));
  assert.deepEqual(WebAssembly.Module.imports(module), [{module:'env', name:'observe', kind:'function'}]);
  let index = 0;
  const instance = await WebAssembly.instantiate(module, {env:{
    observe(due, requested, accepted) {
      assert.equal([due, requested, accepted].join(' '), expected[index], 'Decision ' + index);
      assert.ok(due >= 0 && due <= 2 && accepted >= 0 && accepted <= requested);
      ++index;
    }
  }});
  instance.exports.replay();
  assert.equal(index, expected.length);
});
