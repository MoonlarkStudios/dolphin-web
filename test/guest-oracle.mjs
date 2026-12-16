// SPDX-License-Identifier: GPL-2.0-or-later
// Local build check: node test/guest-oracle.mjs swap fp
import assert from 'node:assert/strict';
import {frameCases, checkFrame, entryLoads} from './guest-frame.mjs';
import {checkMultiBlock} from './guest-multiblock.mjs';
import {buildJoinOracle} from './join/oracle.mjs';
import {mkdtempSync, readFileSync, rmSync, symlinkSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {guestAssets} from './guest.mjs';
import {packagedVariants} from '../scripts/guest-variants.mjs';
import {browserDirectory, browserEngine, browserProbeNames, browserVariants, verifyProbeSet} from '../scripts/browser-engine.mjs';

const args = process.argv.slice(2);
const direct = args[0] === '--direct';
const manifest = 'emulatorjs-build/guest/digests.json';
const build = direct ? undefined : readFileSync(manifest);
const available = direct ? browserVariants : new Map(packagedVariants(JSON.parse(build)));
const names = direct ? browserProbeNames(args.slice(1)) : args;
const probes = direct && verifyProbeSet(names);
if (!direct && (!names.length || names.some(name => !available.has(name)) || new Set(names).size !== names.length))
  throw Error('Expected --direct or distinct packaged variants from ' + [...available.keys()].join(', '));

const source = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
const {loadOracleCore, makeRng, randomState, PRODUCTION_DISABLE_MASK, REGALLOC_OFF} =
  await import(pathToFileURL(source + '/tests/helpers/jit-oracle.mjs'));
const {probeRelaxedMadd} = await import(pathToFileURL(source + '/src/relaxed-madd-probe.js'));
const canFuse = probeRelaxedMadd() === 'fused';
const blr = 0x4e800020, sentinel = 0x80002000;

// The oracle maps r1 to the middle of its 256-byte scratch area. Read the
// 16 bytes at -16 and write *independent* registers to the 16 bytes at +16.
// A broken swap on both sides of a load/store round trip could cancel out.
const memory = [
  0x8061fff0, 0xc021fff4, 0xc861fff8, // lwz r3, lfs f1, lfd f3
  0x90810010, 0xd0410014, 0xd8810018, // stw r4, stfs f2, stfd f4
  blr
];
// Observe all three CR write paths in one block. mfcr also reads the
// untouched fields and the summary overflow copied from XER.
const comparisons = [
  0x7c832000, 0x7d032040, // cmpw cr1,r3,r4 and cmplw cr2,r3,r4
  0x2e038000, 0x2b84ffff, // cmpwi cr4,r3,-32768 and cmplwi cr7,r4,65535
  0x34a30001, 0x7cc00026  // addic. r5,r3,1 and mfcr r6
];
// The return tests CR1.SO in the same generated block.
const soClear = [...comparisons, 0x4c870020]; // bnslr cr1
const soSet = [...comparisons, 0x4d870020];   // bsolr cr1
const arithmetic = [
  0xec8110fa, // fmadds f4,f1,f3,f2
  0xeca100f2, // fmuls f5,f1,f3
  0xecc11028  // fsubs f6,f1,f2
];
const setFpr = (state, reg, value) => new DataView(state.buffer).setFloat64((48 + 4 * reg) * 4, value, true);

function* cases(fused) {
  yield* frameCases(randomState, makeRng, fused);
  const cr = makeRng(621);
  for (const [a, b] of [[-2147483648, 2147483647], [2147483647, -2147483648],
    [-1, -1], [0, 0], [-32768, 65535], [65535, 65536]]) {
    for (const xer of [0, 0x40000000, 0x80000000, 0xc0000000]) {
      const state = randomState(cr);
      state[3] = a;
      state[4] = b;
      state[33] = xer; // vary OV independently of SO
      for (const program of [soSet, soClear]) {
        const taken = (program === soSet) === Boolean(xer >>> 31);
        const nextPC = taken ? sentinel : 0x80003000 + 4 * program.length;
        yield {name:'CR ' + [a, b, xer, taken], program, state, nextPC};
      }
    }
  }
  const rng = makeRng(2060);
  for (let bit = 0; bit < 32; ++bit) {
    const state = randomState(rng);
    state[36] = 0;
    state[37] = 0x2032;
    state[204] = 1 << bit;
    state[4] = ~(1 << bit);
    setFpr(state, 2, (bit % 2 ? -1.125 : 1.125) * 2 ** (bit - 16));
    yield {name:'memory bit ' + bit, program:memory, state};
  }
  // Double opcodes with the same SUBOP5 and an unrelated fadds must
  // retain their original dispatch even when the FP import is forced.
  const control = randomState(rng);
  control[36] = 0;
  control[37] = 0x2932;
  setFpr(control, 1, 1 + 2 ** -33);
  setFpr(control, 2, 2 ** -40);
  setFpr(control, 3, 1 + 2 ** -47);
  yield {name:'fmadd fmul fsub fadds', state:control,
    program:[0xfc8110fa, 0xfca100f2, 0xfcc11028, 0xece1102a, blr], baselineCalls:4, guardedCalls:4};

  // The baseline sends FE0 or FE1 to the FP import. Rotate the instructions
  // so each can fault first, including a fault pending before the first op.
  // FPSCR.VE traps infinity * 0 and infinity - infinity.
  for (const [i, op] of ['fmadds', 'fmuls', 'fsubs'].entries()) {
    const program = [...arithmetic.slice(i), ...arithmetic.slice(0, i), blr];
    for (const {label, values = [1.5, -2, 3], msr = 0x2932, fpscr = 0,
      vector, pending = 0, baselineCalls, guardedCalls} of [
      {label:'ordinary', msr:0x2032},
      {label:'FE clear with enables', msr:0x2032, fpscr:0xf8, baselineCalls:0, guardedCalls:0},
      ...[0x2832, 0x2132, 0x2932].map(msr => ({label:'exception mode ' + msr, msr, guardedCalls:0})),
      ...[8, 16, 32, 64, 128, 0x40000000].map(fpscr => ({label:'FPSCR mask ' + fpscr, fpscr, guardedCalls:3})),
      {label:'masked invalid', values:[Infinity, Infinity, 0]},
      {label:'sticky flags', fpscr:0x82060000},
      {label:'pending program', pending:0x80, vector:0x700},
      {label:'pending DSI', pending:0x08, vector:0x300},
      {label:'FE without FP', msr:0x932, vector:0x800},
      {label:'zero', values:[-0, 0, 1]},
      {label:'subnormal', values:[2 ** -149, 2 ** -148, -0.5], fpscr:4},
      {label:'nan', values:[NaN, 1, Infinity]},
      ...[0, 1, 2, 3].map(fpscr => ({label:'tie ' + fpscr, values:[1 + 2 ** -24, 2 ** -55, 1], fpscr})),
      {label:'invalid', values:[Infinity, Infinity, 0], fpscr:0x80, vector:0x700},
      {label:'lazy FPU', msr:0x32, vector:0x800}
    ]) {
      const state = randomState(rng);
      state[36] = fpscr;
      state[37] = msr;
      state[46] = pending;
      values.forEach((value, i) => setFpr(state, i + 1, value));
      yield {name:op + ' ' + label, program, state, vector, baselineCalls, guardedCalls};
    }
  }
}

// Inspect one synchronous compilation outside the timed browser runs.
function captureBlock(run) {
  const original = WebAssembly.Module;
  const modules = [];
  try {
    WebAssembly.Module = new Proxy(original, {
      construct(target, args) {
        modules.push(Buffer.from(args[0]));
        return Reflect.construct(target, args);
      }
    });
    const result = run();
    assert.equal(modules.length, 1, 'Expected one generated block');
    return {result, bytes:modules[0]};
  } finally {
    WebAssembly.Module = original;
  }
}

// The two guards intentionally have the same results and FP import counts.
// Check the pinned emitter's branch placement for each of the three ops.
// Match instructions around the checks without pinning state offsets.
function checkGuardBranches(bytes, deferred, label) {
  const msr = [0x41, 0x80, 0xd2, 0, 0x71, 0x41, 0x80, 0xc0, 0, 0x46]; // (MSR & 0x2900) == FP
  const lazy = [0x04, 0x7f, 0x41, 1, 0x05]; // if (result i32), const 1, else
  const load = [0x20, 0, 0x28, 2]; // local.get 0, i32.load
  const start = Buffer.from([...msr, ...(deferred ? lazy : []), ...load]);
  const end = Buffer.from([0x71, 0x72, 0x45, 0x71, deferred ? 0x0b : 0x72]); // end or i32.or
  const arithmeticIf = Buffer.from([0x04, 0x40]); // if void
  let cursor = 0;
  for (const op of arithmetic) {
    const first = bytes.indexOf(start, cursor);
    assert.ok(first >= 0, label + ' missing guard for ' + op.toString(16));
    const branch = bytes.indexOf(arithmeticIf, first + start.length);
    assert.ok(branch >= first + start.length + end.length, label + ' missing arithmetic branch');
    assert.deepEqual(bytes.subarray(branch - end.length, branch), end, label + ' incorrect guard ending');
    cursor = branch + arithmeticIf.length;
  }
  assert.equal(bytes.indexOf(start, cursor), -1, label);
}

// A state match alone would also pass if the candidate always fell back.
// Observe the generated block's general FP import during one synchronous run.
function countFallbacks(run, expected, label) {
  const original = WebAssembly.Instance;
  let calls = 0, blocks = 0;
  try {
    WebAssembly.Instance = new Proxy(original, {
      construct(target, [module, imports]) {
        const {fp} = imports.env;
        assert.equal(typeof fp, 'function', label);
        ++blocks;
        const env = {...imports.env, fp(...args) { ++calls; return fp(...args); }};
        return new target(module, {...imports, env});
      }
    });
    const result = run();
    assert.equal(blocks, 1, label);
    assert.equal(calls, expected, label);
    return result;
  } finally {
    WebAssembly.Instance = original;
  }
}

// Rc requests an update of CR1. The pinned compiler declines these forms
// before it emits an arithmetic block. Keep them out of the compiled count.
function checkRecordForms(core) {
  const state = randomState(makeRng(2060));
  state[36] = 0;
  state[37] = 0x2932;
  core.compileWithFp(false);
  for (const word of arithmetic) {
    const result = core.run([word | 1, ...arithmetic, blr], state);
    assert.equal(result.code, 2, 'Expected the interpreter for Rc');
    assert.equal(result.compiledBlocks, 0);
    assert.equal(result.compiledOps, 0);
  }
}

// Bias the seeded sweep towards the new path. Retain random status flags
// and operands, then interleave individual trap enables and pending faults.
function sweepGuard(core, fused, name) {
  const rng = makeRng(2060);
  const modes = [0x2932, 0x2832, 0x2132];
  let compared = 0, exceptions = 0;
  core.compileWithFp(false);
  for (const fprf of [false, true]) {
    core.setFprf(fprf);
    for (let i = 0; i < 4096; ++i) {
      const state = randomState(rng);
      state[37] = modes[i % modes.length];
      const enable = i % 5 === 0 ? 8 << (Math.trunc(i / 5) % 5) : 0;
      state[36] = (state[36] & ~0x400000f8) | enable;
      state[46] = i % 64 === 1 ? 8 : i % 64 === 2 ? 128 : 0;
      const first = Math.trunc(i / modes.length) % arithmetic.length;
      const program = [...arithmetic.slice(first), ...arithmetic.slice(0, first), blr];
      const mask = PRODUCTION_DISABLE_MASK | (i % 2 ? REGALLOC_OFF : 0);
      const result = core.run(program, state, mask);
      const label = name + ' seed=2060 i=' + i + ' fused=' + fused + ' fprf=' + fprf;
      assert.equal(result.code, 0, label + ': ' + result.message);
      assert.equal(result.compiledBlocks, 1, label);
      assert.equal(result.compiledOps, program.length, label);
      if (result.jit[47] !== sentinel) ++exceptions;
      ++compared;
    }
  }
  assert.ok(exceptions > 0, 'Expected exception coverage');
  console.log(name, compared, 'random programs matched, fused=' + fused, 'exceptions', exceptions);
}

async function loadCore(name, variant) {
  if (!direct) {
    guestAssets({linked:false, variant});
    return loadOracleCore(pathToFileURL('emulatorjs-build/guest/' + (variant?.folder ?? '')));
  }
  // The oracle requires standalone filenames. Resolve the real JS module
  // so Emscripten pthreads can still find engine.js beside it.
  const candidate = variant ? name : undefined;
  browserEngine(true, candidate);
  const sourceDir = browserDirectory(true, candidate);
  const dir = mkdtempSync('libretro-build/oracle-');
  try {
    for (const ext of ['js', 'wasm'])
      symlinkSync(resolve(sourceDir, 'engine.' + ext), dir + '/dolphin-core-upstream.' + ext);
    return await loadOracleCore(pathToFileURL(dir + '/'));
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}

function checkEntryLoads(core, name) {
  const rng = makeRng(621);
  for (const [label, words, original, reduced, fault = false] of [
    // addi r3,r4,1 / addi r4,r4,2 / ori r5,r3,3. Only r4 is live at entry.
    ['forward', [0x38640001, 0x38840002, 0x60650003], [3, 4, 5], [4]],
    // rlwimi reads the destination. An overwrite later cannot erase that use.
    ['alias', [0x5083091a, 0x38640001, 0x38830002], [3, 4], [3, 4]],
    // li r0,1 / ori r31,r0,1 / addi r31,r31,2
    ['zero base', [0x38000001, 0x601f0001, 0x3bff0002], [0, 31], []],
    ['load barrier', [0x80a10000, 0x38640001, 0x38830002], [1, 3, 4, 5], [1, 3, 4, 5]],
    // Halt after the first write. The third op must leave r6 unchanged.
    ['FP fault', [0x38640001, arithmetic[0], 0x38c50001], [3, 4, 5, 6], [4, 5, 6], true]
  ]) {
    const state = randomState(rng);
    state[37] = fault ? 0x32 : 0x2032;
    core.compileWithFp(fault);
    for (const disabled of [false, true]) {
      const mask = PRODUCTION_DISABLE_MASK | (disabled ? REGALLOC_OFF : 0);
      const {bytes, result} = captureBlock(() => core.run([...words, blr], state, mask));
      assert.equal(result.code, 0, label + ': ' + result.message);
      assert.equal(result.compiledBlocks, 1, label);
      assert.equal(result.compiledOps, words.length + 1, label);
      assert.equal(result.jit[47], fault ? 0x800 : sentinel, label);
      if (fault) assert.equal(result.jit[240], 0x80003004, label);
      const expected = name === 'loads' || name === 'census' ? reduced : original;
      const dense = name === 'frame' || name === 'census';
      const indices = dense ? expected.map(gpr => original.indexOf(gpr)) : expected;
      assert.deepEqual(entryLoads(bytes), disabled ? [] : indices, name + ' ' + label);
    }
  }
}

async function check(name, fused, variant, reference, compileJoin) {
  const core = await loadCore(name, variant);
  assert.ok(core, 'Missing pinned oracle in ' + name);
  core.setFusedMadd(fused);
  if (direct) checkEntryLoads(core, name);
  checkRecordForms(core);
  const states = [];
  const guarded = variant?.build === 'guard';
  let memoryBytes, comparisonBytes;
  let branchesChecked = false;
  for (const fprf of [false, true]) {
    core.setFprf(fprf);
    if (direct && name === 'both') checkMultiBlock(core, name, fused, fprf);
    if (direct && variant?.joined) checkMultiBlock(core, name, fused, fprf, compileJoin);
    for (const {name:probe, program, state, vector, nextPC, frame, baselineCalls = 3, guardedCalls} of cases(fused)) {
      const label = name + ' ' + probe + ' fprf=' + fprf;
      core.compileWithFp(vector === 0x800);
      const run = () => core.run(program, state);
      let result;
      if (frame) {
        const block = captureBlock(run);
        checkFrame(block.bytes, frame, name === 'frame' || name === 'census', label);
        result = block.result;
      } else if (program === soClear && comparisonBytes === undefined) {
        const block = captureBlock(run);
        comparisonBytes = block.bytes.length;
        result = block.result;
      } else if (program === memory && memoryBytes === undefined) {
        const block = captureBlock(run);
        memoryBytes = block.bytes.length;
        result = block.result;
      } else if (guarded && !branchesChecked && guardedCalls === 0) {
        const block = captureBlock(() => countFallbacks(run, guardedCalls, label));
        checkGuardBranches(block.bytes, name === 'fallback', label);
        branchesChecked = true;
        result = block.result;
      } else if (guardedCalls !== undefined) {
        result = countFallbacks(run, guarded ? guardedCalls : baselineCalls, label);
      } else result = run();
      // Code 0 checks the interpreter against generated code, including the
      // 4 KiB memory window. Also require the entire straight line to compile.
      assert.equal(result.code, 0, label + ': ' + result.message);
      assert.equal(result.compiledBlocks, 1, label);
      assert.equal(result.compiledOps, program.length, label);
      assert.equal(result.jit[47], vector ?? nextPC ?? sentinel, label);
      if (vector) assert.equal(result.jit[240], 0x80003000, label);
      if (variant) assert.deepEqual(result.jit, reference.states[states.length], label);
      states.push(result.interp);
    }
  }
  if (name === 'swap')
    assert.ok(memoryBytes < reference.memoryBytes, 'Expected a smaller generated memory block');
  if (name === 'select')
    assert.ok(comparisonBytes < reference.comparisonBytes, 'Expected a smaller generated CR block');
  console.log(name, states.length, 'compiled programs matched, fused=' + fused,
    'memory bytes', memoryBytes, 'CR bytes', comparisonBytes);
  if (guarded) {
    assert.ok(branchesChecked, 'Missing masked arithmetic probe');
    sweepGuard(core, fused, name);
  }
  return {states, memoryBytes, comparisonBytes};
}

const directory = direct && names.some(name => available.get(name).joined) &&
  mkdtempSync('libretro-build/join-oracle-');
try {
  const compileJoin = directory && buildJoinOracle(directory);
  for (const fused of canFuse ? [false, true] : [false]) {
    const reference = await check('baseline', fused);
    for (const name of names) await check(name, fused, available.get(name), reference, compileJoin);
  }
} finally {
  if (directory) rmSync(directory, {recursive:true, force:true});
}
if (build) assert.ok(build.equals(readFileSync(manifest)), 'Guest build changed during comparison');
if (direct) assert.ok(probes.equals(verifyProbeSet(names)), 'Direct build changed during comparison');
