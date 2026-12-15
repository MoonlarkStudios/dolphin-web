// SPDX-License-Identifier: GPL-2.0-or-later
// Local build check: node test/guest-oracle.mjs swap fp
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {guestAssets} from './guest.mjs';
import {packagedVariants} from '../scripts/guest-variants.mjs';

const manifest = 'emulatorjs-build/guest/digests.json';
const build = readFileSync(manifest);
const available = new Map(packagedVariants(JSON.parse(build)));
const names = process.argv.slice(2);
if (!names.length || names.some(name => !available.has(name)) || new Set(names).size !== names.length)
  throw Error('Expected distinct packaged variants from ' + [...available.keys()].join(', '));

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
const arithmetic = [
  0xec8110fa, // fmadds f4,f1,f3,f2
  0xeca100f2, // fmuls f5,f1,f3
  0xecc11028  // fsubs f6,f1,f2
];
const setFpr = (state, reg, value) => new DataView(state.buffer).setFloat64((48 + 4 * reg) * 4, value, true);

function* cases() {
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

// The synchronous oracle compiles the first memory program into one module.
// Measure only that compilation, outside all timed browser runs. Keep the
// original constructor and its static methods intact even on an exception.
function measureBlock(run) {
  const original = WebAssembly.Module;
  const sizes = [];
  try {
    WebAssembly.Module = new Proxy(original, {
      construct(target, args) {
        sizes.push(args[0].byteLength);
        return Reflect.construct(target, args);
      }
    });
    const result = run();
    assert.equal(sizes.length, 1, 'Expected one generated memory block');
    return {result, bytes:sizes[0]};
  } finally {
    WebAssembly.Module = original;
  }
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
function sweepGuard(core, fused) {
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
      const label = 'guard seed=2060 i=' + i + ' fused=' + fused + ' fprf=' + fprf;
      assert.equal(result.code, 0, label + ': ' + result.message);
      assert.equal(result.compiledBlocks, 1, label);
      assert.equal(result.compiledOps, program.length, label);
      if (result.jit[47] !== sentinel) ++exceptions;
      ++compared;
    }
  }
  assert.ok(exceptions > 0, 'Expected exception coverage');
  console.log('guard', compared, 'random programs matched, fused=' + fused, 'exceptions', exceptions);
}

async function check(name, fused, variant, reference) {
  guestAssets({linked:false, variant});
  const dir = pathToFileURL('emulatorjs-build/guest/' + (variant?.folder ?? ''));
  const core = await loadOracleCore(dir);
  assert.ok(core, 'Missing pinned oracle in ' + name);
  core.setFusedMadd(fused);
  checkRecordForms(core);
  const states = [];
  let memoryBytes;
  for (const fprf of [false, true]) {
    core.setFprf(fprf);
    for (const {name:probe, program, state, vector, baselineCalls = 3, guardedCalls} of cases()) {
      const label = name + ' ' + probe + ' fprf=' + fprf;
      core.compileWithFp(vector === 0x800);
      const run = () => core.run(program, state);
      let result;
      if (program === memory && memoryBytes === undefined)
        ({result, bytes:memoryBytes} = measureBlock(run));
      else if (guardedCalls !== undefined)
        result = countFallbacks(run, name === 'guard' ? guardedCalls : baselineCalls, label);
      else result = run();
      // Code 0 checks the interpreter against generated code, including the
      // 4 KiB memory window. Also require the entire straight line to compile.
      assert.equal(result.code, 0, label + ': ' + result.message);
      assert.equal(result.compiledBlocks, 1, label);
      assert.equal(result.compiledOps, program.length, label);
      assert.equal(result.jit[47], vector ?? sentinel, label);
      if (vector) assert.equal(result.jit[240], 0x80003000, label);
      if (variant) assert.deepEqual(result.jit, reference.states[states.length], label);
      states.push(result.interp);
    }
  }
  if (name === 'swap')
    assert.ok(memoryBytes < reference.memoryBytes, 'Expected a smaller generated memory block');
  console.log(name, states.length, 'compiled programs matched, fused=' + fused, 'memory bytes', memoryBytes);
  if (name === 'guard') sweepGuard(core, fused);
  return {states, memoryBytes};
}

for (const fused of canFuse ? [false, true] : [false]) {
  const reference = await check('baseline', fused);
  for (const name of names) await check(name, fused, available.get(name), reference);
}
assert.ok(build.equals(readFileSync(manifest)), 'Guest build changed during comparison');
