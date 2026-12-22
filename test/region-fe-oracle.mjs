// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise assembled regions and live CPU dispatch alongside the block oracle.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {verifyProbeSet} from '../scripts/browser-engine.mjs';
import {loadDirectOracle} from './direct-oracle.mjs';
import {checkMsr} from './region-msr-cases.mjs';
import {checkXer} from './region-xer-cases.mjs';
import {checkReturns} from './region-return-cases.mjs';
import {checkRfi} from './region-rfi-cases.mjs';
import {checkUnmatched} from './region-unmatched-cases.mjs';
import {checkContinuation} from './region-continuation-cases.mjs';
import {checkFunctionCap} from './region-function-cases.mjs';
import {checkSplitOracle} from './region-split/oracle.mjs';
import {checkAlignment} from './region-alignment-cases.mjs';
import {checkGather} from './region-gather-cases.mjs';
import {pairedInstaller} from './region-pair.mjs';

const comparisons = new Map([
  [undefined, {names:['regions','region-fe'], label:'FE'}],
  ['--msr', {names:['region-fe','region-msr'], label:'MSR', check:checkMsr}],
  ['--xer', {names:['region-msr','region-xer'], label:'XER', check:checkXer}],
  ['--returns', {names:['region-xer','region-returns'], label:'returns', check:checkReturns}],
  ['--rfi', {names:['region-xer','region-rfi'], label:'RFI', check:checkRfi}],
  ['--split', {names:['region-rfi','region-split'], label:'split', check:checkContinuation}],
  ['--continue', {names:['region-rfi','region-continue'], label:'continuation', check:checkContinuation}],
  ['--unmatched', {names:['region-rfi','region-unmatched'], label:'unmatched', check:checkUnmatched}]
]);
const args = process.argv.slice(2).filter(arg => arg !== '--no-fprf');
assert.ok(args.length <= 1 && comparisons.has(args[0]), 'Select a single compiler comparison');
const {names, label, check} = comparisons.get(args[0]);
const sharedCompiler = check === checkUnmatched || check === checkContinuation;
const rfi = check === checkRfi || sharedCompiler;
const guardedMsr = names[0] !== 'regions';
const probes = verifyProbeSet(names);
const source = pathToFileURL((process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/');
const upstream = file => import(new URL(file, source));
const {loadAotCore, bigEndian, HELPER_SIGNATURES, ORACLE_CODE:pc, STOP} =
  await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK} = await upstream('tests/helpers/jit-oracle.mjs');
const {assembleRegion, regionHeapOfBytes, patchRegionHeap} = await upstream('src/aot-region-module.js');
const {regionHash} = await upstream('src/aot-plan.js');
const mask = PRODUCTION_DISABLE_MASK;
assert.ok(mask & (1 << 18)); // Chain cache.
assert.ok(mask & (1 << 16)); // Fragment handles.
const blr = 0x4e800020, addi = 0x38630001, fadd = 0xfc22182a, stw = 0x90610010;
const modes = [0x800, 0x100, 0x900];
const baseline = await loadDirectOracle(names[0], loadAotCore);
const core = await loadDirectOracle(names[1], loadAotCore);
const m = core.module;
const fprf = !process.argv.includes('--no-fprf');

function identity({module:m}) {
  const ptr = m._malloc(16);
  try {
    m._DolphinWeb_AotKeyParts(ptr);
    const [version, codegen] = new Uint32Array(m.HEAPU8.buffer, ptr, 2);
    return {version, codegen, layout:m._DolphinWeb_AotLayoutHash() >>> 0};
  } finally { m._free(ptr); }
}

for (const c of [baseline, core]) {
  c.module._SetCachedInterpreterDisableMask(mask);
  c.module._DolphinWeb_SetFprfForTest(Number(fprf));
}
const old = identity(baseline), current = identity(core);
if (check === checkContinuation) {
  // The continuation translator also publishes PPR1 after its code.
  // The fragment layout, instruction mask and return protocol are unchanged.
  assert.equal(old.version, 0x72c00026);
  assert.deepEqual(current, {...old, version:0x72e00026});
} else if (sharedCompiler) {
  assert.deepEqual(old, current);
} else {
  assert.notEqual(old.version, current.version);
  assert.notEqual(old.layout, current.layout);
}
assert.equal(old.codegen, current.codegen);
assert.equal(current.codegen & 0x3fffffff, mask);
assert.equal(Boolean(current.codegen >>> 31), fprf);
const statePtr = m._DolphinWeb_AotTestSetUp() >>> 0;
const layout = m._malloc(16);
m._DolphinWeb_JitStateLayout(layout);
const npc = statePtr + new Uint32Array(m.HEAPU8.buffer)[layout / 4 + 1];
m._free(layout);
assert.ok(statePtr && npc > statePtr);

function state(fe, {fpscr = 0, pending = 0, values = [1.5, -2]} = {}) {
  const words = new Uint32Array(248);
  words[1] = 0x80100000;
  words[34] = STOP;
  words[36] = fpscr;
  words[37] = 0x2032 | fe;
  words[46] = pending;
  const view = new DataView(words.buffer);
  values.forEach((v, i) => view.setFloat64(4 * (48 + 4 * (i + 2)), v, true));
  return words;
}

function compile(words, at = pc, c = core, chain = false, codegen = mask) {
  const ranges = [[at, at + 4 * words.length]];
  c.loadState(state(0), at);
  c.load(at, bigEndian(words));
  const fragment = c.translate(at, {ranges, mask:codegen});
  assert.ok(fragment, 'Expected an eligible prefix');
  const {bytes} = assembleRegion([fragment], {helpers:HELPER_SIGNATURES,
    pcOffset:c.pcOffset, memoryPages:c.memoryPages, fragmentEntries:true, chain});
  const hash = regionHash(address => words[(address - at) / 4], ranges);
  const handle = c.compile(bytes);
  assert.ok(handle > 0);
  return {bytes, handle, entries:fragment.entries, members:[{ranges, hash}]};
}

function snapshot() {
  return {words:core.state(), budget:core.downcount(), npc:new Uint32Array(m.HEAPU8.buffer)[npc / 4],
    ...(rfi && {flags:m._DolphinGuestRfiState(), memory:m._DolphinGuestRfiMemory(),
      pending:m._DolphinGuestPageTablePending()})};
}
let trials = 0;
function compare(words, steps, run, budget = 1000, at = pc, prepare, inspect) {
  const reset = () => {
    prepare?.();
    core.loadState(words, at);
    core.setDowncount(budget);
  };
  reset();
  for (let i = 0; i < steps; ++i) core.interpretOne();
  const expected = snapshot();
  inspect?.('interpreter');
  reset();
  run();
  inspect?.('region');
  assert.deepEqual(snapshot(), expected);
  ++trials;
}

const arithmetic = [addi, fadd, stw, blr];
const stock = compile(arithmetic, pc, baseline);
const body = compile(arithmetic);
for (const fe of modes) {
  baseline.loadState(state(fe), pc);
  assert.equal(baseline.runRegion(stock.handle), guardedMsr ? 0 : 4);
  for (const values of [[1.5,-2], [Infinity,-Infinity], [NaN,1], [-0,0], [Number.MIN_VALUE,1]]) {
    compare(state(fe, {values}), 4, () => assert.equal(core.runRegion(body.handle), 0));
  }
  for (const fpscr of [8, 16, 32, 64, 128, 0x40000000])
    compare(state(fe, {fpscr}), 0, () => assert.equal(core.runRegion(body.handle), 4));
  for (const pending of [8, 0x80])
    compare(state(fe, {pending}), 0, () => assert.equal(core.runRegion(body.handle), 4));
  const lazy = state(fe);
  lazy[37] &= ~0x2000;
  compare(lazy, 0, () => assert.equal(core.runRegion(body.handle), 1));
  compare(state(fe | 1), 0, () => assert.equal(core.runRegion(body.handle), 4));
}

// Without MMU emulation an unmapped store is discarded. Check MMU
// refusal separately at the install boundary below.
for (const fe of modes) {
  const fault = state(fe);
  fault[1] = 0x60000000;
  compare(fault, 4, () => assert.equal(core.runRegion(body.handle), 0));
}

// Defer the control instruction itself. Reanalyzing the prefix must keep
// the addi result live even though the suffix overwrites it.
const fpscrOps = [0xfc000080, 0xfc00048e, 0xfc00008c, 0xfc00004c, 0xfc00010c, 0xfc00058e];
// The RFI probe admits only the canonical encoding. Keep the reserved Rc bit outside.
const msrOps = [0x7c600124, rfi ? 0x4c000065 : 0x4c000064];
for (const op of [...fpscrOps, ...msrOps]) {
  // The candidate must still defer mtmsr when the feature bit is off.
  const codegen = guardedMsr && op === msrOps[0] ? mask & ~(1 << 27) : mask;
  const prefix = compile([addi, op, 0x38600000, blr], pc, core, false, codegen);
  assert.ok(!prefix.entries.includes(pc + 4));
  for (const fe of [0, ...modes]) {
    compare(state(fe), 1, () => {
      core.runRegion(prefix.handle);
      assert.equal(core.pc(), pc + 4);
    });
  }
}

// A targeted writer begins its own block. Neither a static successor
// nor a separately dispatched entry may bypass the prefix restriction.
const branch = compile([addi, 0x48000008, blr, 0xff00004c, fadd, blr]);
assert.ok(!branch.entries.includes(pc + 12));
for (const fe of modes)
  compare(state(fe), 2, () => {
    core.runRegion(branch.handle);
    assert.equal(core.pc(), pc + 12);
  });

// Enable invalid-operation traps via mtfsb1 VE. The interpreter must
// resume at the writer and take the program exception at the add.
const writer = compile([addi, 0xff00004c, fadd, blr]);
for (const fe of modes) {
  compare(state(fe, {values:[Infinity, -Infinity]}), 3, () => {
    core.runRegion(writer.handle);
    assert.equal(core.pc(), pc + 4);
    core.interpretOne();
    assert.ok(core.state()[36] & 0x80);
    assert.equal(core.runRegion(writer.handle), 4);
    assert.equal(core.interpretOne(), 1);
    assert.equal(core.pc(), 0x700);
  });
}

// frsp and fctiwz can set sticky XX inside the region. Enabling XE in
// the next instruction must deliver the exception at the writer itself.
for (const op of [0xfc201018, 0xfc20101e]) {
  const inexact = compile([op, 0xff80004c, blr]);
  for (const fe of modes)
    compare(state(fe, {values:[1.1, 0]}), 2, () => {
      core.runRegion(inexact.handle);
      assert.equal(core.pc(), pc + 4);
      assert.equal(core.state()[36] & 0x42000000, 0x02000000);
      assert.equal(core.interpretOne(), 1);
      assert.equal(core.pc(), 0x700);
    });
}

// Two modules and a static branch into an FP block. Exercise both the
// initial lookup and the cached chain, then invalidate its target.
const target = pc + 0x100;
const first = compile([addi, 0x480000fc], pc, core, true);
const second = compile([fadd, stw, blr], target, core, true);
function install(region, layout, cpu = core) {
  cpu.queueRegion(region.bytes, region.entries, region.members, layout);
  cpu.serviceRegions();
}
core.setRegionsEnabled(true);
core.setRegionChaining(true);
// Deliberately corrupt a layout bit when both probes use the same compiler.
install(first, sharedCompiler ? (old.layout ^ 1) >>> 0 : old.layout);
assert.equal(core.regionCount(), 0);
const skipped = m._DolphinWeb_AotRegionsSkippedMmu();
core.setMMUMode(true);
try {
  install(first);
  assert.equal(m._DolphinWeb_AotRegionsSkippedMmu(), skipped + 1);
  assert.equal(core.regionCount(), 0);
  compare(state(0x900), 0, () => assert.equal(core.dispatchRegion(), 0));
} finally { core.setMMUMode(false); }
install(first);
install(second);
assert.equal(core.regionCount(), 2);
for (const fe of modes) {
  const start = core.regionChainStats().chained;
  for (let round = 0; round < 2; ++round)
    compare(state(fe), 5, () => assert.equal(core.dispatchRegion(), 1));
  assert.equal(core.regionChainStats().chained, start + 2);
  compare(state(fe), 2, () => assert.equal(core.dispatchRegion(), 1), 1);
  compare(state(fe, {fpscr:0x80}), 0, () => assert.equal(core.dispatchRegion(), 0));
}
core.load(target, bigEndian([addi]));
core.invalidate(target, 4);
compare(state(0x900), 2, () => assert.equal(core.dispatchRegion(), 1));
assert.equal(core.pc(), target);
assert.equal(core.dispatchRegion(), 0);

// Two bl calls across three modules. Only a guest return (3) to the
// expected LR can resume each caller. The continuations add to r3 and
// store it to scratch. A guard exit (0) or helper halt (2) must pass
// through both callers without executing either continuation.
function checkNested(outer, leafProgram, cases, prepare) {
  const middle = outer + 0x100, leaf = middle + 0x100;
  const mflr6 = 0x7cc802a6, mtlr6 = 0x7cc803a6;
  install(compile([0x48000101, stw, 0x480003f8], outer, core, true)); // bl middle; stw; b out
  install(compile([mflr6, 0x480000fd, addi, mtlr6, blr], middle, core, true)); // bl leaf
  install(compile(leafProgram, leaf, core, true));
  for (const [words, steps, end, stops] of cases(leaf, outer + 0x400)) {
    core.regionStats(0);
    m._DolphinWeb_RegionCallStats(1);
    try {
      compare(words, steps, () => assert.equal(core.dispatchRegion(), 1), 1000, outer, prepare);
      assert.equal(core.pc(), end);
      const ptr = m._DolphinWeb_RegionCallStats(-1) >>> 0;
      const calls = new Uint32Array(m.HEAPU8.buffer, ptr, 6);
      assert.equal(calls[0], 2);
      assert.equal(calls[5], 2); // peak depth
      assert.equal(core.regionStats().regionStops, stops);
    } finally {
      m._DolphinWeb_RegionCallStats(0);
    }
  }
}

if (check) {
  const {makeRng, randomState} = await upstream('tests/helpers/jit-oracle.mjs');
  const pair = sharedCompiler && pairedInstaller({baseline, core, compile, install, regionHeapOfBytes, patchRegionHeap});
  check({baseline, core, mask, modes, pc, state, compile, compare, install, checkNested, makeRng, randomState, pair});
}
if (check === checkContinuation) {
  await checkFunctionCap({core, pc, state, compare, compile, install, upstream, mask:current.codegen});
  if (args[0] === '--split')
    await checkSplitOracle({core, pc, state, compare, install, source, upstream, mask:current.codegen});
  checkGather({baseline, core, state, compile, compare, pc});
  checkAlignment({core, state, compile, compare, pc});
}
console.log(trials, 'region ' + label, 'trials matched, fprf=' + fprf);
assert.ok(probes.equals(verifyProbeSet(names)), 'Probes changed during the oracle run');
