// SPDX-License-Identifier: GPL-2.0-or-later
// Opt-in synthetic comparison against the linked interpreter. Build the
// wasm-emitter register_restore example for wasm32 with research enabled.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyProbeSet} from '../../scripts/browser-engine.mjs';
import {loadDirectOracle} from '../direct-oracle.mjs';
import {installRam, transfer} from './expressions.js';

const names = ['region-continue'];
const probes = verifyProbeSet(names);
const source = pathToFileURL((process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/');
const upstream = file => import(new URL(file, source));
const {loadAotCore, bigEndian, ORACLE_CODE} = await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK} = await upstream('tests/helpers/jit-oracle.mjs');
const {coreAotKeyParts, coreHeapBases, coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
const {assembleRegion} = await upstream('src/aot-region-module.js');
const target = process.env.CARGO_TARGET_DIR || 'compiler/target';
const worker = new WebAssembly.Module(readFileSync(join(target,
  'wasm32-unknown-unknown/release/examples/register_restore.wasm')));
const emit = transfer(worker, 'region', 'publish', 'register_restore_v1', 4, receive);

function receive(buffer, ptr, length, words) {
  const header = new DataView(buffer, ptr, length);
  const field = index => header.getUint32(4 * index, true);
  const heap = field(0), hot = field(1), fallback = field(2), count = field(3);
  const start = 16 + 4 * count;
  assert.ok(count > 0 && count < words.length && length > start);
  const calls = Array.from({length:count}, (_, i) => field(4 + i));
  const prefix = new Uint8Array(buffer, ptr + start, length - start).slice();
  assert.deepEqual([...prefix.slice(0, 4)], [2, 64, 2, 64]);
  assert.ok(hot > 4 && hot + 1 === heap && heap + 5 < fallback);
  assert.deepEqual([...prefix.slice(fallback - 3, fallback)], [12, 1, 11]);
  assert.deepEqual([...prefix.slice(-2)], [0, 11]);
  let previous = fallback;
  for (const call of calls) {
    assert.ok(call > previous);
    previous = call + 5;
  }
  for (const offset of [heap, ...calls])
    assert.deepEqual([...prefix.slice(offset - 1, offset + 5)],
      [offset === heap ? 0x41 : 0x10, 128, 128, 128, 128, 0]);
  return {prefix, heap, calls};
}

const core = await loadDirectOracle(names[0], loadAotCore);
const m = core.module;
m._SetCachedInterpreterDisableMask(PRODUCTION_DISABLE_MASK);
m._DolphinWeb_SetFusedMadd(1);
const statePtr = m._DolphinWeb_AotTestSetUp() >>> 0;
assert.ok(statePtr);
const heapBases = coreHeapBases(m);
assert.equal(heapBases[0], core.ram().byteOffset);
const ptr = m._malloc(16);
try {
  m._DolphinWeb_JitStateLayout(ptr);
  assert.deepEqual([...new Uint32Array(m.HEAPU8.buffer, ptr, 4)], [0, 4, 752, 1]);
} finally { m._free(ptr); }

// One 400-byte interval, including gaps and an overlapping lmw / lwz.
// Enter at lmw r13,20(r3) or skip directly to lwz r0,-12(r3).
function program(mask, firstGqr) {
  const mtspr = spr => 0x7c0003a6 | ((spr & 31) << 16) | ((spr >>> 5) << 11);
  const uses = [mtspr(8), 0x7c000120 | (mask << 12),
    ...[firstGqr, 914, 915, 916, 917, 918, 919].map(mtspr), mtspr(9)];
  const words = [0xb9a30014];
  for (const [i, offset] of [-12, 76, 100, 124, 148, 172, 196, 220, 244, 268, 384].entries()) {
    words.push(0x80030000 | (offset & 0xffff));
    if (i < uses.length) words.push(uses[i]);
  }
  return Uint32Array.from(words);
}

// Build a stand-alone host around the prefix. A distinct return value
// witnesses the untouched fallback boundary. Only the successful join
// advances PC/NPC and charges the complete sequence.
const refused = 7;
function fragment({entry, words, charge, throughGqr}, simd, layout) {
  assert.equal(emit(words, words.length, entry, charge + 1, simd), null);
  const {prefix, heap, calls} = emit(words, words.length, entry, charge, simd);
  assert.equal(calls.length, throughGqr);
  const head = [9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c,
    3, 0x7f, 4, 0x7b, 3, 0x7f, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58];
  const next = entry + 4 * words.length;
  const pc = [0x41, 128 | (next & 127), 128 | (next >>> 7 & 127), 128 | (next >>> 14 & 127),
    128 | (next >>> 21 & 127), (next >> 28) & 127];
  const code = Uint8Array.from([...head, ...prefix, 0x41, refused, 0x0f, 0x0b,
    0x20, 0, ...pc, 0x36, 2, 0, 0x20, 0, ...pc, 0x36, 2, 4,
    0x20, 0, 0x20, 58, 0x41, charge, 0x6b, 0x36, 2, 0xf0, 5, 0x41, 0, 0x0b]);
  const relocs = [installRam(code, head.length + heap, heapBases[0]),
    ...calls.map(offset => ({kind:'import', name:'interpret', offset:head.length + offset}))];
  return {entry, entries:[entry], layout, heapBases, code, relocs};
}

function snapshot() {
  return {state:core.state(), budget:core.downcount(),
    npc:new Uint32Array(m.HEAPU8.buffer, statePtr + 4, 1)[0],
    cr:new BigUint64Array(m.HEAPU8.buffer, statePtr + 672, 8).slice()};
}

const ram = new Uint8Array(24 << 20);
assert.equal(core.ram().length, ram.length);
const totals = {success:0, privilege:0, alignment:0, refused:0};
function compare(handle, path, {address = 0x80080000, msr = 0x2032, xer = 0, pending = 0,
    budget = path.charge, cr = 0x01234567, outcome = 'success'}) {
  const {entry, words, charge, throughGqr, faultCharge} = path;
  const state = Uint32Array.from({length:248}, (_, i) => Math.imul(i + 1, 0x9e3779b9));
  state[3] = address + 12;
  state.set([0xfacedead, xer, 0x55555555, 0xabababab, 0x15000, msr], 32);
  state[46] = pending;
  const data = Uint8Array.from({length:400}, (_, i) => (i * 137 + (i >>> 4) + 11) & 255);
  new DataView(data.buffer).setUint32(88, cr);
  if (outcome !== 'refused') core.load(address, data);
  const reset = () => {
    core.loadState(state, entry);
    core.setDowncount(budget);
  };
  reset();
  ram.set(core.ram());
  const rejects = outcome === 'refused';
  const privilege = outcome === 'privilege', alignment = outcome === 'alignment';
  const traps = privilege || alignment;
  const steps = alignment ? 1 : privilege ? throughGqr : words.length;
  if (!rejects) {
    for (let i = 0; i < steps; ++i)
      assert.equal(core.interpretOne(), Number(traps && i === steps - 1));
    assert.equal(core.downcount(), budget - (alignment ? 11 : privilege ? faultCharge : charge));
    assert.equal(core.pc(), alignment ? 0x600 : privilege ? 0x700 : entry + 4 * steps);
    if (traps) assert.equal(core.state()[240], entry + 4 * (steps - 1));
    assert.equal(Buffer.compare(core.ram(), ram), 0);
  }
  const expected = snapshot();
  reset();
  assert.equal(core.runRegion(handle), rejects ? refused : traps ? 3 : 0);
  assert.deepEqual(snapshot(), expected);
  assert.equal(Buffer.compare(core.ram(), ram), 0);
  ++totals[outcome];
}

for (const fprf of [0, 1]) {
  m._DolphinWeb_SetFprfForTest(fprf);
  const key = coreAotKeyParts(m), layout = m._DolphinWeb_AotLayoutHash() >>> 0;
  assert.equal(key.compilerVersion, 0x72c00025);
  assert.deepEqual([key.codegenMask, layout], fprf ? [0xc8270000, 0x9ad4b883] : [0x48270000, 0x225b3795]);
  const {assemble} = coreAssembleOptions(m);
  for (const [mask, firstGqr] of [[0xff, 913], [0x81, 912]]) {
    const words = program(mask, firstGqr), entry = ORACLE_CODE + (mask === 0xff ? 0 : 256);
    core.load(entry, bigEndian(words));
    const paths = [
      {entry, words, charge:41, throughGqr:7, faultCharge:19},
      {entry:entry + 4, words:words.slice(1), charge:30, throughGqr:6, faultCharge:8}
    ];
    for (const simd of [0, 1]) {
      const fragments = paths.map(path => fragment(path, simd, layout));
      const unit = assembleRegion(fragments, {...assemble, fragmentEntries:true});
      const handle = core.compile(unit.bytes);
      assert.ok(handle > 0);
      for (const path of paths) {
        compare(handle, path, {address:0x80000000, budget:1});
        compare(handle, path, {address:0x81800000 - 400, cr:0x89abcdef});
        compare(handle, path, {budget:path.charge + 1, cr:0xc350a9e1, xer:0x6000ffff});
        compare(handle, path, {outcome:'privilege', msr:0x6032});
        if (path === paths[0])
          compare(handle, path, {outcome:'alignment', msr:0x6032, address:0x80080001});
        for (const test of [{address:0x80080001}, {address:0x7ffffffc}, {address:0x81800000 - 396},
          {address:0xc0080000}, {address:0xcc000000}, {address:0xfffffff8},
          {msr:0x2012}, {msr:0x2022}, {xer:0x80000000},
          {pending:8}, {pending:0x20}, {pending:0x80, msr:0x6032}])
          compare(handle, path, {outcome:'refused', ...test});
      }
    }
  }
}
assert.ok(probes.equals(verifyProbeSet(names)));
console.log('Register restore, both FPRF modes, scalar and SIMD', totals);
