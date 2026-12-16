import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from '../build-fixture.mjs';

test('joined WASM preserves dirty state, scratch initialization and charged exits', t => {
  const exe = join(fixture(t), 'emit');
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', 'test/join/emit.cpp', '-o', exe]);
  for (const count of [2, 3, 4]) {
    const module = new WebAssembly.Module(execFileSync(exe, [String(count)]));
    const env = Object.fromEntries(WebAssembly.Module.imports(module).map(({name}) =>
      [name, () => assert.fail('unexpected helper ' + name)]));
    env.memory = new WebAssembly.Memory({ initial: 1, maximum: 24576, shared: true });
    const state = new Uint32Array(env.memory.buffer, 8);
    const gprs = new Uint32Array(env.memory.buffer, 8 + 128, 32);
    let charged, stop;
    env.path_next = pointer => {
      assert.equal(pointer, 8);
      assert.equal(state[1], ++charged);
      assert.equal(gprs[31], 10 + charged);
      return charged !== stop;
    };
    const { f } = new WebAssembly.Instance(module, {env}).exports;
    function run(haltAt, stopAt) {
      state[0] = haltAt;
      state[1] = 0;
      gprs[0] = 1;
      gprs[31] = 10;
      charged = 0;
      stop = stopAt;
      const completed = haltAt ? haltAt - 1 : stopAt || count;
      assert.equal(f(8), haltAt ? 1 : stopAt ? 2 : 0);
      assert.equal(charged, Math.min(completed, count - 1));
      assert.equal(state[1], completed);
      assert.equal(gprs[31], 10 + completed);
      assert.equal(gprs[0], [1, 2, 42, 43, 43][completed]);
    }
    run(0, 0);
    for (let i = 1; i <= count; ++i) run(i, 0);
    for (let i = 1; i < count; ++i) run(0, i);
  }
});
