// SPDX-License-Identifier: GPL-2.0-or-later
// Run the worker's instrumented translator on synthetic two-block regions.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {revision} from '../../scripts/runtime.mjs';
import {readSites, instrumentFragment} from './emit.js';
import {checkTraffic} from './metrics.mjs';

const checkout = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], {encoding:'utf8'});
assert.equal(git('rev-parse', 'HEAD').trim(), revision);
git('diff', '--quiet', revision, '--', 'src', 'tests/helpers', 'tests/aot-asm.mjs');
const source = pathToFileURL(checkout + '/');
const upstream = name => import(new URL(name, source));
const {loadAotCore, bigEndian, HELPER_SIGNATURES:helpers, ORACLE_CODE:pc} =
  await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK:mask} = await upstream('tests/helpers/jit-oracle.mjs');
const {asm} = await upstream('tests/aot-asm.mjs');
const {assembleRegion} = await upstream('src/aot-region-module.js');
const core = await loadAotCore(pathToFileURL('libretro-build/browser-probe-region-gpr/'));
const m = core.module;
m._SetCachedInterpreterDisableMask(mask);
const base = m._DolphinWeb_AotTestSetUp() >>> 0;
const layout = m._malloc(16);
m._DolphinWeb_JitStateLayout(layout);
const npc = base + new Uint32Array(m.HEAPU8.buffer, layout, 4)[1];
m._free(layout);
assert.ok(base && npc > base);

function snapshot() {
  return {words:core.state(), npc:new Uint32Array(m.HEAPU8.buffer, npc, 1)[0], budget:core.downcount()};
}

function entries(count = 0, loads = 0, firstWrite = 0, proven = firstWrite) {
  return {count, loads, firstWrite, proven};
}

function edges(count = 0, reloads = 0, overwritten = 0) {
  // Every A block in these fixtures writes exactly one cached GPR.
  return {count, dirty:count, reloads, overwritten};
}

function compileRegion(fragment) {
  const {bytes} = assembleRegion([fragment], {helpers, pcOffset:core.pcOffset,
    memoryPages:core.memoryPages, fragmentEntries:true});
  const handle = core.compile(bytes);
  assert.ok(handle > 0);
  return handle;
}

let trials = 0;
function compile(bo, first, second) {
  const words = [first, asm.bc(bo, 2, pc + 4, pc + 16), second, asm.b(pc + 12, pc + 20)];
  const input = new Uint32Array(248);
  input[0] = 0xdeadbeef;
  input[3] = 0x80100000 - 4; // addi advances to the oracle's scratch window
  input[37] = 0x2032; // Translate both blocks with FP enabled.
  input[176] = 0x12345678;
  core.loadState(input, pc);
  core.load(pc, bigEndian(words));
  const fragment = core.translate(pc, {ranges:[[pc, pc + 16]], mask});
  const sites = readSites(m);
  assert.deepEqual(fragment.entries, [pc, pc + 8]);
  assert.equal(sites.filter(site => !site.edge).length, fragment.entries.length);
  const control = compileRegion(fragment);
  const probe = compileRegion(instrumentFragment({...fragment, sites}));

  return function compare(steps, {direct = false, taken = false, budget = 9, msr = 0x2032, status = 0,
      plain = entries(), memory = entries(), edge = edges(), memoryEdge = edges()}) {
    input[32] = taken === (bo === 12) ? 0x20000000 : 0; // CR0.EQ
    input[37] = msr;
    const reset = () => {
      core.loadState(input, direct ? pc + 8 : pc);
      core.setDowncount(budget);
    };
    reset();
    for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
    const expected = snapshot();
    function run(handle) {
      reset();
      globalThis.dolphinRegions = null;
      m._DolphinGuestGprForTest(1);
      assert.equal(core.runRegion(handle), status);
      m._DolphinGuestGprForTest(0);
      assert.deepEqual(snapshot(), expected);
      return globalThis.dolphinRegions.gpr;
    }
    const gpr = run(probe);
    assert.deepEqual(gpr, {entries:[plain, memory], edges:[edge, memoryEdge]});
    if (steps) checkTraffic(gpr);
    // Running the original second also checks that begin clears previous hits.
    assert.deepEqual(run(control), {entries:[entries(), entries()], edges:[edges(), edges()]});
    ++trials;
  };
}

const advance = asm.addi(3, 3, 4);
for (const fprf of [0, 1]) {
  m._DolphinWeb_SetFprfForTest(fprf);
  const key = m._malloc(16);
  m._DolphinWeb_AotKeyParts(key);
  const codegen = new Uint32Array(m.HEAPU8.buffer, key, 2)[1];
  m._free(key);
  assert.equal(codegen >>> 31, fprf);
  assert.equal(codegen & 0x3fffffff, mask);
  for (const bo of [4, 12]) {
    const add = compile(bo, advance, asm.addi(4, 3, 2));
    add(4, {plain:entries(2, 3, 1), edge:edges(1, 1)});
    add(2, {taken:true, plain:entries(1, 1)});
    for (const budget of [1, 2]) add(2, {budget, plain:entries(1, 1)});
    add(2, {direct:true, plain:entries(1, 2, 1)});
    add(0, {msr:0x2033, status:4}); // Little-endian mode refuses before A.

    // Reading and updating r3 is a reload. An addi source of zero reads no
    // register, even if r0 itself is dirty and is the next destination.
    compile(bo, advance, asm.addi(3, 3, -7))(4, {plain:entries(2, 2), edge:edges(1, 1)});
    compile(bo, asm.addi(0, 3, 4), asm.li(0, -1))(4, {plain:entries(2, 3, 2), edge:edges(1, 0, 1)});

    // lwz writes r4 first but may fault, so the integer proof stops before it.
    compile(bo, advance, asm.lwz(4, 3, 0))(4,
      {plain:entries(1, 1), memory:entries(1, 2, 1, 0), memoryEdge:edges(1, 1)});

    // With FP disabled, reaching B's PC must not count an edge or B's entry.
    const floating = compile(bo, advance, 0xfc22182a); // fadd f1, f2, f3
    floating(2, {msr:0x32, status:1, plain:entries(1, 1)});
    floating(0, {msr:0x32, status:1, direct:true});
  }
}
console.log(trials, 'paired GPR traffic trials matched the interpreter across both FPRF modes');
