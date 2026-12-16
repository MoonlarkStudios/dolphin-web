// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {unpack} from '../multiblock/module.mjs';

function capture(modules) {
  const chunks = [Buffer.from([modules.length])];
  function part(bytes = Buffer.alloc(0)) {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    chunks.push(size, bytes);
  }
  for (const bytes of modules) {
    const {sections, locals, loads, ops} = unpack(bytes);
    part(sections[1]);
    part(sections[2]);
    part(locals);
    for (let i = 0; i < 32; ++i) part(loads.get(i));
    part(ops);
  }
  return Buffer.concat(chunks);
}

// The oracle registers functions in a typed WASM table. Re-export a host
// (i32)->i32 callback to wrap the actual joined module without editing it.
function adapter() {
  return new WebAssembly.Module(Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f,
    2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0,  // import env.f
    7, 5, 1, 1, 102, 0, 0                      // export f
  ));
}

// Built once per --direct join invocation. JitOracleRun uses its own
// ordinary dispatch loop, so this fixture supplies the host's edge checks.
export function buildJoinOracle(directory) {
  const executable = join(directory, 'oracle');
  const source = fileURLToPath(new URL('./oracle.cpp', import.meta.url));
  execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', source, '-o', executable]);
  const wrapper = adapter();
  return (modules, start, [pc, npc, downcount, version]) => {
    assert.equal(version, 1);
    const output = execFileSync(executable, [], {input:capture(modules), maxBuffer:5 * 1024 * 1024});
    const module = new WebAssembly.Module(output.subarray(1));
    function instantiate(Instance, env, test) {
      const view = new DataView(env.memory.buffer);
      let stopped = false;
      function charge() {
        const base = test.state.value;
        const next = view.getUint32(base + npc, true);
        const remaining = view.getInt32(base + downcount, true) - 4;
        view.setUint32(base + pc, next, true);
        view.setInt32(base + downcount, remaining, true);
        test.lastPC.value = next;
        return remaining > 0 && next === start + 16 * test.entered.value && !test.stop.value;
      }
      env.path_next = state => {
        assert.equal(state, test.state.value);
        assert.ok(!stopped && test.entered.value < modules.length);
        stopped = !charge();
        if (!stopped) ++test.entered.value;
        return +!stopped;
      };
      const joined = new Instance(module, {env}).exports.f;
      function f(state) {
        test.state.value = state;
        test.entered.value = 1;
        view.setInt32(state + downcount, test.budget.value, true);
        const status = joined(state);
        assert.equal(status === 2, stopped, 'charged stop status');
        if (stopped) return 0; // resume ordinary blocks at NPC
        if (status === 1) return 1; // helper already charged a partial block
        assert.equal(status, 0);
        assert.equal(test.entered.value, modules.length);
        charge();
        return 0;
      }
      return new Instance(wrapper, {env:{f}});
    }
    return {instantiate, downcount, skipped:output[0]};
  };
}
