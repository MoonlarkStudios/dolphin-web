// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the production capture hook, both Rust workers, real relocation
// and the CPU's binary install queue against Dolphin's PowerPC interpreter.
// Requires the linked region-continue probe. No media or analysis exports.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createBatch} from '../browser/compiler/batch.js';
import {createDirect} from '../browser/compiler/direct/index.js';
import {verifyProbeSet} from '../scripts/browser-engine.mjs';
import {withDirectCapture} from '../scripts/region-assets.mjs';
import {loadDirectOracle} from './direct-oracle.mjs';
import {checkSprAccess} from './production-spr.mjs';

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && args[0] === '--no-fprf'));
const fprf = !args.length;
const names = ['region-continue'], probes = verifyProbeSet(names);
const source = pathToFileURL((process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/');
const upstream = file => import(new URL(file, source));
const {loadAotCore, bigEndian, ORACLE_CODE:pc} = await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK, loadOracleCore} = await upstream('tests/helpers/jit-oracle.mjs');
const {asm} = await upstream('tests/aot-asm.mjs');
const {regionHash} = await upstream('src/aot-plan.js');
const {assembleRegion:reference, claimEntries} = await upstream('src/aot-region-module.js');
const player = await import('../emulatorjs-build/dolphin-webgpu/devices/aot-region-module.js');
function assembleRegion(owners, options) {
  const result = player.assembleRegion(owners,options);
  assert.deepEqual(result,reference(owners,options));
  return result;
}
const {probeRelaxedMadd} = await upstream('src/relaxed-madd-probe.js');
assert.equal(probeRelaxedMadd(), 'fused', 'The direct oracle needs fused relaxed SIMD');

const url = new URL('src/aot-orchestrator.js', source);
const text = withDirectCapture(readFileSync(url)).toString()
  .replaceAll('from "./', 'from "' + new URL('.', url).href);
const {coreAotKeyParts, coreHeapBases, coreRegionTranslator, coreAssembleOptions} =
  await import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'));
const core = await loadDirectOracle(names[0], loadAotCore);
const m = core.module;
assert.equal(m._DolphinWeb_AotAnalysisForTest, undefined);
m._SetCachedInterpreterDisableMask(PRODUCTION_DISABLE_MASK);
m._DolphinWeb_SetFusedMadd(1);
m._DolphinWeb_SetFprfForTest(Number(fprf));
const base = m._DolphinWeb_AotTestSetUp() >>> 0;
assert.ok(base);
const key = {...coreAotKeyParts(m), layout:m._DolphinWeb_AotLayoutHash() >>> 0};
assert.deepEqual(key, {compilerVersion:0x72e00026, codegenMask:fprf ? 0xc8270000 : 0x48270000,
  layout:fprf ? 0x9ad4b883 : 0x225b3795});
const {helperNames, assemble} = coreAssembleOptions(m);
assert.ok(assemble.chain);
const translator = coreRegionTranslator(m, {mask:key.codegenMask, helperNames});
const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../compiler/target', import.meta.url));
const worker = name => new WebAssembly.Module(readFileSync(join(target,
  'wasm32-unknown-unknown/release', name + '_worker.wasm')));
const lower = createBatch(worker('region')), paired = worker('paired');
const scratch = 0x80100000, alias = 0xc0100000;
const leaf = pc + 256, next = pc + 16, stores = pc + 512, exit = pc + 1024;

// Save three raw doubles before overwriting both paired lanes. The final
// loads restore only lane zero. A bad stack can trap after the first store.
function pairedReturn() {
  const memory = (op, t, a, offset) => (op << 26 | t << 21 | a << 16 | offset) >>> 0;
  const words = [asm.stwu(1, 1, -48)];
  for (let i = 0; i < 3; ++i) words.push(memory(54, 29+i, 1, 8+i*8));
  for (let i = 0; i < 13; ++i) words.push(memory(56, i, i%2 ? 5 : 3, (i >> 1)*8));
  for (let i = 0; i < 23; ++i) {
    const dst = 26 + i%6, op = i < 6 ? 12+i%2 : 14+i%2;
    const addend = i < 6 ? 0 : dst;
    words.push(4 << 26 | dst << 21 | (i%12) << 16 | addend << 11 | 12 << 6 | op << 1);
  }
  for (let i = 0; i < 6; ++i) words.push(memory(60, 26+i, 4, i*8));
  for (let i = 0; i < 3; ++i) words.push(memory(50, 29+i, 1, 8+i*8));
  words.push(asm.addi(1, 1, 48), asm.blr());
  assert.equal(words.length, 51);
  return words;
}

function initial({stack = scratch+256, src = scratch, dst = scratch+112, second = scratch+56,
    msr = 0x2032, so = false, gqr = 0, bits = [], round = 0} = {}) {
  const state = new Uint32Array(248);
  state[1] = stack;
  state.set([src, dst, second], 3);
  state.set([src-8, dst-16, second+8], 12);
  state.set([0x18005500, so ? 0x80000000 : 0, exit+3, 19, 0x00015000|round, msr, gqr], 32);
  for (let i = 0; i < 32; ++i)
    state.set([0x11223300+i, 0x7ff00001, 0x55667700+i, 0xc0240000], 48+4*i);
  state.fill(0xabababab, 176, 240);
  const data = new DataView(state.buffer, 176*4, 256);
  for (let i = 0; i < 26; ++i) data.setFloat32(4*i, i+1);
  for (const [at, value] of bits) data.setUint32(at, value);
  return state;
}

// Each write ends in a separate interval. Halfword and word stores at
// byte seven straddle two intervals. Exercise indexed updates as well as
// immediate offsets, then an updating single-lane quantized store.
const indexed = (xo, ra) => 31 << 26 | 6 << 21 | ra << 16 | 7 << 11 | xo << 1;
const storeProgram = [
  38 << 26 | 6 << 21 | 4 << 16 | 7,   // stb
  44 << 26 | 6 << 21 | 4 << 16 | 23,  // sth
  36 << 26 | 6 << 21 | 4 << 16 | 39,  // stw
  indexed(247, 8), indexed(439, 9), indexed(183, 10),
  56 << 26 | 6 << 21 | 3 << 16,                  // psq_l
  61 << 26 | 6 << 21 | 4 << 16 | 1 << 15 | 111,  // psq_stu W=1
  asm.blr()
].map(word => word >>> 0);
const programs = [
  [pc, [asm.addi(3,12,8), asm.addi(4,13,16), asm.addi(5,14,-8), asm.bl(pc+12,leaf),
    asm.addi(10,1,-4), asm.lwz(11,4,0), asm.b(next+8,exit)]],
  [leaf, pairedReturn()],
  [stores, storeProgram]
];
const plans = programs.map(([entry, words]) => {
  const ranges = [[entry, entry + words.length*4]];
  const hash = regionHash(at => words[(at-entry)/4] >>> 0, ranges);
  core.load(entry, bigEndian(words));
  return {entry, ranges, hash};
});

// Two independent sessions consume each proof once. The same retained
// fragment must be a correct fallback before and after batch lowering.
const sessions = [false, true].map(() => createDirect(m, key, paired, {
  signal:new AbortController().signal, coreAotKeyParts, coreHeapBases, regionHash
}));
const captures = [];
m.dolphinCaptureDirect = (module, plan, fragment, at) => {
  captures.push([plan.entry, new Uint32Array(module.HEAPU8.buffer, at, 1)[0]]);
  for (const s of sessions) s.capture(module, plan, fragment, at);
};
const fragments = [];
try {
  for (const plan of plans) {
    core.loadState(initial(), plan.entry);
    const [result] = await translator.translate([plan]);
    assert.equal(result.reason, undefined);
    assert.equal(result.continuations?.length ?? 0, 0);
    for (const s of sessions) s.remember(plan, result);
    fragments.push(result.fragment);
  }
} finally {
  delete m.dolphinCaptureDirect;
}
assert.deepEqual(captures, [[pc, 0], [leaf, 0x31525050], [stores, 0]]);
const claims = claimEntries(fragments);
assert.deepEqual(claims.map(f => f.entries), [[pc, next], [leaf], [stores]]);
const original = structuredClone(claims);
const batch = claims.map(lower);
for (let i = 0; i < claims.length; ++i) assert.notDeepEqual(batch[i].code, claims[i].code);
const variants = [['cpp', claims], ['batch', batch]];
for (const [i, [name, owners]] of variants.slice().entries()) {
  const direct = sessions[i].lower(claims, owners);
  assert.equal(sessions[i].supported, !fprf);
  if (fprf) {
    assert.equal(direct, owners);
  } else {
    assert.equal(direct[0], owners[0]);
    assert.ok(direct[1].code.length > owners[1].code.length);
    assert.equal(direct[2], owners[2]);
    variants.push([name+'+direct', direct]);
  }
}
assert.deepEqual(claims, original);

const expectedRam = new Uint8Array(core.ram().length);
const snapshot = () => ({words:core.state(), budget:core.downcount(),
  npc:new Uint32Array(m.HEAPU8.buffer, base+4, 1)[0]});
let comparisons = 0, invalidations = 0;

function check(name, owners) {
  const unit = assembleRegion(owners, {...assemble, fragmentEntries:true});
  assert.deepEqual([unit.hintsDropped, unit.hintsConflicting], [0, 0]);
  const entries = unit.entries.map(([entry]) => entry);
  assert.deepEqual(entries, [pc, next, leaf, stores]);
  function queue() {
    core.queueRegion(unit.bytes, entries, plans, unit.layout);
    core.serviceRegions();
  }
  function run({entry = pc, budget = 128, trap = false, ...options} = {}) {
    const label = [name, entry, budget, comparisons].join(' ');
    const state = initial(options);
    if (entry === stores)
      state.set([0x89abcdef, 7, state[4]+56, state[4]+72, state[4]+88], 6);
    const reset = () => {
      core.loadState(state, entry);
      core.setDowncount(budget);
    };
    const head = entry === pc ? 4 : 0;
    const gated = options.so || options.msr === 0x32;
    const resumes = entry === next || (entry === pc && budget > 55);
    const steps = gated ? 0 : entry === stores ? storeProgram.length : trap ? head+2 : head +
      (entry !== next && budget > head ? 51 : 0) + (resumes ? 3 : 0);
    reset();
    for (let i = 0; i < steps; ++i)
      assert.equal(core.interpretOne(), Number(trap && i+1 === steps), label);
    const expected = snapshot();
    expectedRam.set(core.ram());
    if (entry === stores && state[4] === alias+112) {
      // MMU::WriteToHardware rotates the full source GPR even for stb/sth.
      const data = new DataView(expectedRam.buffer, scratch-0x80000000, 256);
      for (const start of [112, 168]) {
        for (const offset of [0, 4]) assert.equal(data.getUint32(start+offset), 0x89abcdef);
        for (const offset of [0, 4, 8, 12]) {
          assert.equal(data.getUint32(start+16+offset), 0xef89abcd);
          assert.equal(data.getUint32(start+32+offset), 0xabcdef89);
        }
      }
    }
    if (trap) {
      assert.equal(expected.words[240], leaf+4, label);
      assert.equal(expected.words[1], state[1]-48, label);
    } else {
      assert.equal(expected.budget, budget-steps, label);
    }
    reset();
    assert.equal(core.dispatchRegion(), Number(!gated), label);
    assert.deepEqual(snapshot(), expected, label);
    assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
    assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
    ++comparisons;
  }

  core.setRegionsEnabled(true);
  core.setRegionChaining(true);
  try {
    queue();
    assert.equal(core.regionCount(), entries.length);
    for (const budget of [1, 4, 5, 54, 55, 56, 58, 128]) run({budget});
    for (const budget of [1, 50, 51, 52, 128]) run({entry:leaf, budget});
    run({entry:next});
    run({so:true});
    run({entry:leaf, msr:0x32});
    run({src:alias});
    run({dst:alias+112});
    run({dst:scratch, second:alias+56});
    run({gqr:4});
    run({round:1});
    run({bits:[[56, 0x7fc01234]]});
    run({bits:[[56, 0x7f800000]]});
    run({stack:scratch+255, trap:true});
    run({entry:leaf, stack:scratch+255, trap:true});
    for (const msr of [0x2132, 0x2832, 0x2932])
      for (const budget of [55, 56]) run({msr, budget, bits:[[0, 0x7f000000], [48, 0x7f000000]]});
    // The updating word must commit through the MMU before stfd traps.
    run({stack:alias+255, trap:true});
    run({entry:leaf, stack:alias+255, trap:true});
    for (const gqr of [0, 4, 5, 6, 7, (61 << 8) | 4]) {
      run({entry:stores, gqr});
      run({entry:stores, gqr, dst:alias+112});
      run({gqr, dst:alias+112, budget:55});
      run({gqr, dst:alias+113, budget:55});
    }

    for (const [at, words] of programs) {
      core.load(at, bigEndian([asm.nop()]));
      core.invalidate(at, 4);
      // A stale queued copy must not resurrect either member.
      for (const late of [false, true]) {
        if (late) queue();
        for (const entry of entries) {
          core.loadState(initial(), entry);
          core.setDowncount(128);
          const before = snapshot();
          expectedRam.set(core.ram());
          assert.equal(core.dispatchRegion(), 0);
          assert.deepEqual(snapshot(), before);
          assert.equal(Buffer.compare(core.ram(), expectedRam), 0);
        }
        assert.equal(core.regionCount(), 0);
      }
      core.load(at, bigEndian([words[0]]));
      queue();
      assert.equal(core.regionCount(), entries.length);
      run();
      ++invalidations;
    }
  } finally {
    core.setRegionChaining(false);
    core.setRegionsEnabled(false);
    m._DolphinWeb_AotForgetRegionsForTest();
    assert.equal(core.regionCount(), 0);
  }
}

for (const [name, owners] of variants) check(name, owners);
const block = await loadDirectOracle(names[0], loadOracleCore);
block.setFprf(fprf);
block.setFusedMadd(true);
// The public oracle omits SPRG. Check the pinned layout against GQR0..7
// before observing the adjacent SPR array on either side of a fault.
function sprSnapshot() {
  const state = snapshot();
  const spr = new Uint32Array(m.HEAPU8.buffer, base+4480-912*4, 1024);
  assert.deepEqual(spr.slice(912,920), state.words.slice(38,46));
  return {...state, sprg:spr.slice(272,276)};
}
const spr = await checkSprAccess({asm, pc, exit, core, block, initial, snapshot:sprSnapshot, bigEndian,
  regionHash, translator, claimEntries, lower, assembleRegion, assemble});
assert.ok(probes.equals(verifyProbeSet(names)), 'Probes changed during the oracle run');
console.log({fprf, variants:variants.map(([name]) => name), comparisons, invalidations, spr});
