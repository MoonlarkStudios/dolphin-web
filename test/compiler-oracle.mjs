// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise synthetic PowerPC only. The tracked port includes an interpreter
// and a C++ region translator that run in Node without the player or a disc.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {loadCompiler} from '../compiler/tests/backend.mjs';
import {read} from '../scripts/host-sources.mjs';
import {digest} from '../scripts/player-package.mjs';
import {digests, revision} from '../scripts/runtime.mjs';
import {instrument} from './gpr-traffic/instrument.mjs';
import {checkGuardedLoads} from './compiler-load-oracle.mjs';
import {checkGuards} from './rust-regions/guard-oracle.mjs';
import {checkCensus} from './rust-regions/census-oracle.mjs';
import {checkLoops} from './rust-regions/loop-oracle.mjs';
import {checkEffects} from './rust-regions/effect-oracle.mjs';
import {checkCalls} from './rust-regions/call-oracle.mjs';
import {checkCallChain} from './rust-regions/chain-oracle.mjs';
import {checkEscape} from './rust-regions/escape-oracle.mjs';
import {checkSwap} from './rust-regions/swap-oracle.mjs';
import {checkCarry} from './rust-regions/carry-oracle.mjs';
import {checkDirect} from './rust-regions/direct-oracle.mjs';
import {checkRepeat} from './rust-regions/repeat-oracle.mjs';
import {checkPipeline} from './rust-regions/pipeline-oracle.mjs';
import {checkWord} from './rust-regions/word-oracle.mjs';
import {checkEdge} from './rust-regions/edge-oracle.mjs';
import {checkBatch} from './rust-regions/batch-oracle.mjs';
import {checkBranches} from './rust-regions/branch-oracle.mjs';
import {checkForward} from './rust-regions/forward-oracle.mjs';
import {checkTables} from './rust-regions/table-oracle.mjs';
import {checkLoweredRegions} from './rust-regions/oracle.mjs';

const checkout = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
const source = pathToFileURL(checkout + '/');
// loadAotCore opens the checked-out pair. Verify those bytes as well as the
// pinned Git objects and reject changed helpers before executing the oracle.
for (const [ext, hash] of Object.entries(digests)) {
  const name = 'cores/dolphin/dolphin-core-upstream.' + ext;
  assert.equal(digest(read(name)), hash, 'Unexpected upstream artifact ' + name);
  assert.equal(digest(readFileSync(new URL(name, source))), hash, 'Modified artifact ' + name);
}
execFileSync('git', ['-C', checkout, 'diff', '--quiet', revision, '--',
  'src', 'tests/helpers', 'tests/aot-asm.mjs']);
const upstream = name => import(new URL(name, source));
const {loadAotCore, bigEndian, HELPER_SIGNATURES:helpers, ORACLE_CODE:pc} =
  await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK:mask, makeRng, randomState} = await upstream('tests/helpers/jit-oracle.mjs');
const {asm} = await upstream('tests/aot-asm.mjs');
const {assembleRegion} = await upstream('src/aot-region-module.js');
const plainCompiler = await loadCompiler();
const tracedCompiler = await loadCompiler({trace:true});
const core = await loadAotCore();
const m = core.module;
m._SetCachedInterpreterDisableMask(mask);
const base = m._DolphinWeb_AotTestSetUp() >>> 0;
const layout = m._malloc(16);
m._DolphinWeb_JitStateLayout(layout);
const npc = base + new Uint32Array(m.HEAPU8.buffer, layout, 4)[1];
m._free(layout);
assert.ok(base && npc > base);

function snapshot() {
  const words = new Uint32Array(250);
  words.set(core.state());
  words[248] = new Uint32Array(m.HEAPU8.buffer, npc, 1)[0];
  words[249] = core.downcount();
  return words;
}

function cppRegion(...fragments) {
  const {bytes} = assembleRegion(fragments, {helpers, pcOffset:core.pcOffset, memoryPages:core.memoryPages});
  const handle = core.compile(bytes);
  assert.ok(handle > 0);
  return handle;
}

function rustRegion(words, optimized, totals) {
  const variants = [plainCompiler, tracedCompiler].map(compile => {
    const bytes = compile(pc, words, optimized);
    assert.ok(bytes, 'Rejected supported synthetic region');
    const module = new WebAssembly.Module(bytes);
    assert.deepEqual(WebAssembly.Module.imports(module), []);
    return new WebAssembly.Instance(module).exports;
  });
  return (initial, expected, status, counts) => {
    for (const [trace, {memory, run}] of variants.entries()) {
      const state = new Uint32Array(memory.buffer, 0, 252);
      state.set(initial);
      state.fill(0, 250);
      assert.equal(run(), status);
      assert.deepEqual(state.subarray(0, 250), expected, 'Rust region mismatch, optimized=' + optimized);
      assert.deepEqual([...state.subarray(250)], trace ? counts : [0, 0]);
      totals.loads += state[250];
      totals.stores += state[251];
    }
  };
}

// Include signed immediates, wrapping arithmetic, aliased destinations,
// register zero as a source literal and as a writable register, and backward
// branches. Each condition bit is exercised with both BO polarities.
function fixture(bit, bo, rng) {
  const a = bit, other = (bit + 1) % 32;
  const src = bit % 3 ? (bo === 4 ? a : other) : 0;
  const read = bit !== 0 && bit % 4 === 0 ? other : a;
  const b = bit % 5 ? other : a;
  const taken = bit % 2 ? pc + 16 : pc - 16;
  const exit = bit % 2 ? pc - 20 : pc + 20;
  const imm = [1, -1, -32768, 32767][bit % 4];
  const words = [asm.addi(a, src, imm), asm.bc(bo, bit, pc + 4, taken),
    asm.addi(b, read, ~imm), asm.b(pc + 12, exit)];
  const input = randomState(rng);
  input[33] &= 0x7fffffff; // The stock region entry refuses XER.SO.
  input[37] = 0x2032;
  input[0] = 0x5432abcd;
  if (src && bit % 2) input[src] = 0;
  return {words, input, a, src, b, read, taken, exit};
}

const trials = [
  // Entry offset, branch taken, budget, instruction count, Rust exit code.
  // Dolphin charges cycles for the entire block before testing the budget.
  [0, true, 9, 2, 1], [0, true, 2, 2, 1],
  [0, false, 1, 2, 2], [0, false, 2, 2, 2],
  [0, false, 3, 4, 3], [0, false, 9, 4, 3],
  [8, false, 1, 2, 3], [8, true, 9, 2, 3]
];

function check(bit, bo, rng, totals) {
  const {words, input, a, src, b, read, taken, exit} = fixture(bit, bo, rng);
  core.load(pc, bigEndian(words));
  core.loadState(input, pc);
  const fragment = core.translate(pc, {ranges:[[pc, pc + 16]], mask});
  assert.deepEqual(fragment.entries, [pc, pc + 8]);
  const baseline = rustRegion(words, false, totals.baseline);
  const optimized = rustRegion(words, true, totals.optimized);
  const probes = [];
  try {
    for (const inputsOnly of [false, true]) {
      const probe = instrument(core, fragment, words, {inputsOnly});
      probes.push({probe, inputsOnly, totals:inputsOnly ? totals.inputsOnly : totals.cpp});
      probes.at(-1).handles = [cppRegion(probe.plain), cppRegion(probe.fragment)];
    }
    for (const [offset, branch, budget, steps, status] of trials) {
      const flag = 0x80000000 >>> bit;
      input[32] = branch === (bo === 12) ? input[32] | flag : input[32] & ~flag;
      const reset = () => {
        core.loadState(input, pc + offset);
        core.setDowncount(budget);
      };
      reset();
      const initial = snapshot();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      assert.equal(expected[47], status === 1 ? taken : status === 2 ? pc + 8 : exit);
      assert.equal(core.downcount(), budget - steps);
      const blocks = [];
      if (!offset) blocks.push([a, src]);
      if (status === 3) blocks.push([b, read]);
      const inputs = blocks.map(([, s]) => s).filter(s => s !== 0);
      const outputs = blocks.map(([d]) => d);
      const forwarded = steps === 4 && a !== 0 && a === read;
      for (const {probe, handles, inputsOnly, totals:traffic} of probes) {
        for (const handle of handles) {
          reset();
          probe.reset();
          assert.equal(core.runRegion(handle), 0);
          assert.deepEqual(snapshot(), expected, 'C++ region mismatch');
        }
        const {loads, stores, matches} = probe.read();
        // The original C++ prologue also loads destination-only registers.
        assert.deepEqual(loads, inputsOnly ? inputs :
          blocks.flatMap(([d, s]) => s && d !== s ? [d, s].sort((x,y) => x - y) : [d]));
        assert.deepEqual(stores, outputs);
        assert.deepEqual(matches, forwarded ? [a] : []);
        traffic.loads += loads.length;
        traffic.stores += stores.length;
        traffic.matches += matches.length;
      }
      baseline(initial, expected, status, [inputs.length, outputs.length]);
      optimized(initial, expected, status, [inputs.length - Number(forwarded), new Set(outputs).size]);
      ++totals.cases;
    }
  } finally {
    for (const {probe} of probes) probe.close();
  }
}

for (const fprf of [0, 1]) {
  m._DolphinWeb_SetFprfForTest(fprf);
  const key = m._malloc(16);
  m._DolphinWeb_AotKeyParts(key);
  const codegen = new Uint32Array(m.HEAPU8.buffer, key, 2)[1];
  m._free(key);
  assert.equal(codegen >>> 31, fprf);
  assert.equal(codegen & 0x3fffffff, mask);
  const rng = makeRng(0x3471ad);
  const totals = {cases:0, cpp:{loads:0, stores:0, matches:0}, inputsOnly:{loads:0, stores:0, matches:0},
    baseline:{loads:0, stores:0}, optimized:{loads:0, stores:0}};
  for (const bo of [4, 12]) for (let bit = 0; bit < 32; ++bit) check(bit, bo, rng, totals);
  assert.equal(totals.cases, 512);
  console.log('Synthetic Dolphin interpreter comparisons', {fprf, ...totals});
  checkGuardedLoads({core, pc, asm, bigEndian, mask, cppRegion, snapshot,
    compilers:[plainCompiler, tracedCompiler], fprf});
  checkLoweredRegions({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkGuards({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkCensus({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkLoops({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkEffects({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkCalls({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkEscape({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkSwap({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkCarry({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  await checkDirect({core, pc, asm, bigEndian, mask, upstream, snapshot, fprf});
  checkRepeat({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkPipeline({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkWord({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkEdge({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkBatch({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkBranches({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkTables({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
  checkForward({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf});
}

const {regionHash} = await upstream('src/aot-plan.js');
await checkCallChain({loadAotCore, pc, asm, bigEndian, mask, assembleRegion, helpers, regionHash});
