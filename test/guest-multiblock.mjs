// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic, fixed-layout blocks only. Keep the pinned engine and its
// interpreter as the reference. Nothing here runs in a game.
import assert from 'node:assert/strict';
import {joinBlocks} from './multiblock/module.mjs';

const start = 0x80003000, sentinel = 0x80002000;

// Only the first module is replaced. On a side exit the oracle resumes at
// the actual PC and compiles the rest of the program as ordinary blocks.
function run(core, words, input, plan, {budget, stop}) {
  const mutable = value => new WebAssembly.Global({value:'i32', mutable:true}, value);
  const test = {state:mutable(0), budget:mutable(budget), stop:mutable(+stop),
    entered:mutable(0), lastPC:mutable(0)};
  const original = WebAssembly.Instance;
  let memory;
  const helpers = [];
  try {
    WebAssembly.Instance = new Proxy(original, {
      construct(target, [module, imports]) {
        if (memory) return new target(module, imports);
        const env = {...imports.env};
        memory = env.memory;
        // Count actual calls, including slow memory paths. Only fma is
        // independent of guest state. A helper may have invalidated a link.
        for (const [name, fn] of Object.entries(env)) {
          if (typeof fn !== 'function' || name === 'fma') continue;
          env[name] = (...args) => {
            test.stop.value = 1;
            helpers.push(name);
            return fn(...args);
          };
        }
        return new target(plan.module, {env, test});
      }
    });
    const result = core.run(words, input);
    assert.equal(result.code, 0, result.message);
    assert.ok(test.state.value);
    const remaining = new DataView(memory.buffer).getInt32(test.state.value + plan.downcount, true);
    return {result, remaining, helpers, entered:test.entered.value, lastPC:test.lastPC.value >>> 0};
  } finally {
    WebAssembly.Instance = original;
  }
}

function reference(core, words, input) {
  const modules = [];
  const original = WebAssembly.Module;
  try {
    WebAssembly.Module = new Proxy(original, {
      construct(target, [bytes]) {
        modules.push(Buffer.from(bytes));
        return new target(bytes);
      }
    });
    const result = core.run(words, input);
    assert.equal(result.code, 0, result.message);
    assert.equal(result.compiledBlocks, modules.length);
    assert.equal(result.compiledOps, modules.length * 4);
    return {modules, result};
  } finally {
    WebAssembly.Module = original;
  }
}

export function checkMultiBlock(core, fused, fprf) {
  let count = 0;
  core.compileWithFp(true);
  try {
    for (const fp of [false, true]) {
      const add = 0x38630001, compare = 0x2c030000; // addi r3,r3,1 / cmpwi r3,0
      const words = [
        add, 0x90610010, compare, 0x41820014, // stw r3,16(r1), beq C
        add, fp ? 0xec8110fa : 0x80850010, compare, 0x4d820020, // fmadds or lwz r4,16(r5), beqlr
        add, 0x38a40001, 0x38830001, 0x4e800020 // r5 = r4+1, r4 = r3+1, blr
      ];
      const base = new Uint32Array(248);
      base[1] = base[5] = 0x80100080;
      base[3] = 50;
      base[34] = sentinel;
      base[37] = 0x2032;
      // f1, f2 and f3 start at 1, 2 and 3.
      base[53] = 0x3ff00000;
      base[57] = 0x40000000;
      base[61] = 0x40080000;
      const {modules} = reference(core, words, base);
      assert.equal(modules.length, 3);
      const plan = joinBlocks(modules, start, core.stateLayout());
      assert.deepEqual(plan.skipped, fp ? [3, 3] : [3, 3, 4, 5]);
      // r3 = -1 bypasses B. r3 = -2 returns from B. The fault
      // variant compiles with the FPU enabled and runs with it disabled.
      const cases = [
        {entered:3}, {entered:1, stop:true}, {entered:1, r3:-1}, {entered:2, r3:-2},
        ...[3, 4, 5, 7, 8, 9].map(budget => ({budget, entered:budget <= 4 ? 1 : budget <= 8 ? 2 : 3})),
        {entered:1, store:0x00100080, helper:'write_u32'},
        ...(fp ? [{entered:2, msr:0x2932, helper:'fp'}, {entered:2, msr:0x32, helper:'fp', fault:true}]
          : [{entered:2, address:0x00100080, helper:'read_u32'}, {entered:3, address:0xc0100080}])
      ];
      for (const scenario of cases) {
        const {budget = 16, stop = false, entered, r3, store, address, msr, helper, fault} = scenario;
        const input = base.slice();
        input[1] = store ?? base[1];
        input[3] = r3 ?? base[3];
        input[5] = address ?? base[5];
        input[37] = msr ?? base[37];
        const ref = reference(core, words, input);
        // Each entered block must match the ordinary lowering for this input.
        assert.deepEqual(ref.modules.slice(0, entered), modules.slice(0, entered));
        const actual = run(core, words, input, plan, {budget, stop});
        // A side exit can still produce the right state. Require the
        // expected number of joined entries and ordinary resumptions.
        assert.equal(actual.entered, entered);
        const completed = fault ? entered - 1 : entered;
        const returns = completed === 3 || (completed === 2 && r3 === -2);
        const next = r3 === -1 ? start + 32 : start + completed * 16;
        assert.equal(actual.lastPC, returns ? sentinel : next);
        assert.deepEqual(actual.helpers, helper ? [helper] : []);
        // A fault in B's second instruction charges A and just two
        // operations in B. Ordinary blocks after a side exit are uncharged
        // in JitOracleRun. The measured debit belongs solely to our module.
        assert.equal(actual.remaining, budget - (fault ? 6 : entered * 4));
        assert.equal(actual.result.compiledBlocks, ref.result.compiledBlocks - entered + 1);
        assert.equal(actual.result.compiledOps, actual.result.compiledBlocks * 4);
        assert.deepEqual(actual.result.jit, ref.result.interp);
        assert.equal(actual.result.jit[47], fault ? 0x800 : sentinel);
        if (fault) assert.equal(actual.result.jit[240], start + 20);
        ++count;
      }
    }
  } finally {
    core.compileWithFp(false);
  }
  console.log('both', count, 'joined block paths matched, fused=' + fused, 'fprf=' + fprf);
}
