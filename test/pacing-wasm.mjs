import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {fixture} from './build-fixture.mjs';

test('native and WASM agree on field requests, audio pulls, queue limits and timer deadlines', async t => {
  const dir = fixture(t);
  const native = join(dir, 'pacing');
  const wasm = join(dir, 'pacing.wasm');
  const source = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
  const tools = process.env.WASM_TOOLCHAIN_DIR || join(source, '.tools');
  // Source-only CI supplies system Clang. Local upgrade checks use the port's compiler.
  const clang = process.env.PACING_WASM_CLANG || resolve(tools, 'emsdk/upstream/bin/clang');
  const flags = ['-std=c11', '-O3', '-ffp-contract=off', '-Wall', '-Wextra', '-Werror', 'test/pacing-replay.c'];
  execFileSync('cc', [...flags, '-o', native]);
  execFileSync(clang, ['--target=wasm32-unknown-emscripten', '-ffreestanding', '-nostdlib',
    ...flags, '-Wl,--no-entry,--export=replay', '-o', wasm]);
  const expected = execFileSync(native, {encoding:'utf8'}).trimEnd().split('\n');
  const fields = 18000;
  const deadlines = 1800;
  assert.equal(expected.length, fields + deadlines);
  const module = await WebAssembly.compile(readFileSync(wasm));
  assert.deepEqual(WebAssembly.Module.imports(module).sort((a, b) => a.name.localeCompare(b.name)), [
    {module:'env', name:'observe', kind:'function'},
    {module:'env', name:'observe_deadlines', kind:'function'}
  ]);
  let index = 0, timer = 0, diverged = false, boosts = 0;
  const instance = await WebAssembly.instantiate(module, {env:{
    observe(due, requested, accepted, boosted, fit) {
      assert.equal([due, requested, accepted, boosted, fit].join(' '), expected[index], 'Decision ' + index);
      assert.ok(boosted >= requested && fit <= boosted && fit >= accepted);
      if (fit > accepted) ++boosts;
      assert.ok(due >= 0 && due <= 2 && accepted >= 0 && accepted <= requested);
      ++index;
    },
    observe_deadlines(now, regular, recovery) {
      assert.deepEqual([now, regular, recovery], expected[fields + timer].split(' ').map(Number),
        'Timer turn ' + timer);
      assert.ok(regular >= now && Number.isFinite(regular) && Number.isFinite(recovery));
      if (regular !== recovery) diverged = true;
      ++timer;
    }
  }});
  instance.exports.replay();
  assert.equal(index, fields);
  assert.ok(boosts > 0 && boosts < fields, 'Expected both refill and ordinary decisions');
  assert.equal(timer, deadlines);
  assert.ok(diverged, 'No timer turn exercised the recovery policy');
});
