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
        if (plan.instantiate) return plan.instantiate(target, env, test);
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

function checkRamProof(core, words, base, compileJoin) {
  const changed = (index, op) => {
    const program = words.with(index, op);
    const {modules, result} = reference(core, program, base);
    return {program, result, compile:() => compileJoin
      ? compileJoin(modules, start, core.stateLayout())
      : joinBlocks(modules, program, start, core.stateLayout())};
  };
  function check({program, result, compile}, expected) {
    const actual = run(core, program, base, compile(), {budget:16, stop:false});
    assert.equal(actual.entered, 4);
    assert.deepEqual(actual.helpers, []);
    assert.equal(actual.remaining, 0);
    assert.equal(actual.result.compiledBlocks, 1);
    assert.deepEqual(actual.result.jit, result.interp);
    assert.equal(actual.result.jit[6], expected);
  }
  // Only the original proof-of-concept shares an address. The live
  // emitter must execute all three variants and read the adjacent word.
  for (const [index, op, rejection] of [
    [2, 0x38210004, /Unexpected store block/], // addi r1,r1,4
    [9, 0x38210004, /unchanged address/],
    [12, 0x80c10014, /matching word/] // lwz r6,20(r1)
  ]) {
    const probe = changed(index, op);
    if (compileJoin) check(probe, 0);
    else assert.throws(probe.compile, rejection);
  }
  // A second store through the alias in r5 must be visible to D.
  check(changed(5, 0x90650010), base[3] + 2); // stw r3,16(r5)
  return compileJoin ? 4 : 1;
}

export function checkMultiBlock(core, fused, fprf, compileJoin) {
  let count = 0;
  core.compileWithFp(true);
  try {
    for (const fp of [false, true]) {
      const add = 0x38630001, compare = 0x2c030000; // addi r3,r3,1 / cmpwi r3,0
      const words = [
        add, 0x90610010, compare, 0x41820014, // stw r3,16(r1), beq C
        add, fp ? 0xec8110fa : 0x80850010, compare, 0x4d820020, // fmadds or lwz r4,16(r5), beqlr
        add, 0x38a40001, 0x38830001, 0x4d820020, // r5 = r4+1, r4 = r3+1, beqlr
        0x80c10010, 0x38e50002, 0x39040002, 0x4e800020 // reload A's word via r1, use r5/r4, blr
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
      assert.equal(modules.length, 4);
      if (!fp) count += checkRamProof(core, words, base, compileJoin);
      const plans = new Map();
      for (const length of [2, 3, 4]) {
        const path = modules.slice(0, length);
        const plan = compileJoin
          ? compileJoin(path, start, core.stateLayout())
          : joinBlocks(path, words, start, core.stateLayout());
        const expected = [3];
        if (length >= 3) expected.push(...(fp ? [3] : [3, 4, 5]));
        // The live emitter only reuses adjacent initializers. The original
        // synthetic probe also retains r1 across the gap in B and C.
        if (length === 4) expected.push(...(compileJoin ? [4, 5] : [1, 4, 5]));
        if (compileJoin) assert.equal(plan.skipped, expected.length);
        else assert.deepEqual(plan.skipped, expected);
        plans.set(length, plan);
      }
      // r3 = -1 bypasses B. r3 = -2 returns from B. The fault
      // variant compiles with the FPU enabled and runs with it disabled.
      const cases = [
        {entered:4}, {entered:2, length:2}, {entered:3, length:3},
        {entered:1, stop:true}, {entered:1, r3:-1}, {entered:2, r3:-2},
        ...[3, 4, 5, 7, 8, 9, 11, 12, 13].map(budget => ({budget, entered:Math.ceil(budget / 4)})),
        {entered:4, store:0xc0100080}, {entered:4, store:0x80100040},
        {entered:1, store:0x00100080, helper:'write_u32'},
        ...(fp ? [{entered:2, msr:0x2932, helper:'fp'}, {entered:2, msr:0x32, helper:'fp', fault:true}]
          : [{entered:2, address:0x00100080, helper:'read_u32'}, {entered:4, address:0xc0100080}])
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
        const actual = run(core, words, input, plans.get(scenario.length ?? 4), {budget, stop});
        // A side exit can still produce the right state. Require the
        // expected number of joined entries and ordinary resumptions.
        assert.equal(actual.entered, entered);
        const completed = fault ? entered - 1 : entered;
        const returns = completed === 4 || (completed === 2 && r3 === -2);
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
        if (entered === 4) assert.equal(actual.result.jit[6], input[3] + 1);
        assert.equal(actual.result.jit[47], fault ? 0x800 : sentinel);
        if (fault) assert.equal(actual.result.jit[240], start + 20);
        ++count;
      }
    }
  } finally {
    core.compileWithFp(false);
  }
  console.log(compileJoin ? 'join' : 'both', count, 'joined block paths matched, fused=' + fused, 'fprf=' + fprf);
}
