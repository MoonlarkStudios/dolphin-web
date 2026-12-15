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
const {loadOracleCore, makeRng, randomState} =
  await import(pathToFileURL(source + '/tests/helpers/jit-oracle.mjs'));
const {probeRelaxedMadd} = await import(pathToFileURL(source + '/src/relaxed-madd-probe.js'));
const fused = probeRelaxedMadd() === 'fused';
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
    program:[0xfc8110fa, 0xfca100f2, 0xfcc11028, 0xece1102a, blr]};

  // MSR.FE0 + FE1 forces the generated block through the FP import. Rotate
  // the instructions so each can fault first. FPSCR.VE enables the invalid
  // operation trap for infinity * 0 and infinity - infinity.
  for (const [i, op] of ['fmadds', 'fmuls', 'fsubs'].entries()) {
    const program = [...arithmetic.slice(i), ...arithmetic.slice(0, i), blr];
    for (const [label, a, b, c, msr, fpscr, vector] of [
      ['ordinary', 1.5, -2, 3, 0x2032, 0],
      ['zero', -0, 0, 1, 0x2932, 0],
      ['subnormal', 2 ** -149, 2 ** -148, -0.5, 0x2932, 4],
      ['nan', NaN, 1, Infinity, 0x2932, 0],
      ...[0, 1, 2, 3].map(mode => ['tie ' + mode, 1 + 2 ** -24, 2 ** -55, 1, 0x2932, mode]),
      ['invalid', Infinity, Infinity, 0, 0x2932, 0x80, 0x700],
      ['lazy FPU', 1, 2, 3, 0x32, 0, 0x800]
    ]) {
      const state = randomState(rng);
      state[36] = fpscr;
      state[37] = msr;
      setFpr(state, 1, a);
      setFpr(state, 2, b);
      setFpr(state, 3, c);
      yield {name:op + ' ' + label, program, state, vector};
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

async function check(name, variant, reference) {
  guestAssets({linked:false, variant});
  const dir = pathToFileURL('emulatorjs-build/guest/' + (variant?.folder ?? ''));
  const core = await loadOracleCore(dir);
  assert.ok(core, 'Missing pinned oracle in ' + name);
  core.setFusedMadd(fused);
  const states = [];
  let memoryBytes;
  for (const fprf of [false, true]) {
    core.setFprf(fprf);
    for (const {name:probe, program, state, vector} of cases()) {
      const label = name + ' ' + probe + ' fprf=' + fprf;
      core.compileWithFp(vector === 0x800);
      const run = () => core.run(program, state);
      let result;
      if (program === memory && memoryBytes === undefined)
        ({result, bytes:memoryBytes} = measureBlock(run));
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
  return {states, memoryBytes};
}

const reference = await check('baseline');
for (const name of names) await check(name, available.get(name), reference);
assert.ok(build.equals(readFileSync(manifest)), 'Guest build changed during comparison');
