// SPDX-License-Identifier: GPL-2.0-or-later
// Translate synthetic PowerPC only. The exported modules use a small
// independent heap. No guest memory, linked core or profile is exported.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {normalFirst} from './call-order.js';
import {BatchPipeline} from './pipeline.js';
import {markReturn} from './return-live.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const heap = {ramBase:0x20000, l1Base:0x30000};
const word = 0x12345678, budget = 6, state = 4096, msr = 0x2032;
const wordAt = heap.ramBase + 0x100000; // oracle scratch at guest 0x80100000

// Exercise both entry paths on the exact bytes sent to the browser. A
// successful local call cannot need a chain lookup or a slow memory read.
function isolated(bytes, memory, entry, lr, cases, cr, markerBase) {
  const unexpected = () => assert.fail('Unexpected synthetic call helper');
  const env = {memory:new WebAssembly.Memory(memory), table:new WebAssembly.Table({element:'anyfunc', initial:0}),
    read_u32:unexpected, region_chain:unexpected};
  const {exports} = new WebAssembly.Instance(new WebAssembly.Module(bytes), {env});
  const bytesInUse = new Uint8Array(env.memory.buffer);
  const input = new DataView(bytesInUse.buffer);
  for (const invoke of [exports.f, exports.fragments.get(0)]) {
    for (const c of cases) {
      bytesInUse.fill(0);
      input.setUint32(wordAt, word, false);
      for (const [offset, value] of [[0, entry], [672, cr[0]], [676, cr[1]],
        [736, msr], [752, budget], [84128, c.depth]])
        input.setUint32(state + offset, value, true);
      // Check all effects, including the cap counter (also live with
      // statistics off), and require every other byte to stay unchanged.
      const expected = new DataView(bytesInUse.slice().buffer);
      for (const [offset, value] of [[0, c.pc], [4, c.pc], [32, c.r3], [36, c.r4],
        [752, c.downcount], [864, lr], [84152, Number(c.depth >= 64)]])
        expected.setUint32(state + offset, value, true);
      if (markerBase !== undefined) {
        const counters = [1, Number(c.depth >= 64), Number(c.depth < 64), 0];
        counters.forEach((value, i) => expected.setBigUint64(markerBase + 8*i, BigInt(value), true));
      }
      assert.equal(invoke(state), c.status);
      assert.equal(Buffer.compare(bytesInUse, new Uint8Array(expected.buffer)), 0);
    }
  }
}

export async function callTierFixture({core, base, pc, asm, census, translate, coreAssembleOptions,
    assembleRegion, claimEntries, patchRegionHeap, snapshot}, {neighbors = 1, extra = 0, privateReturn} = {}) {
  const entry = pc + 0x60000, lr = entry + 4;
  const leaf = entry + 1024, cold = entry + 1280, exit = entry + 1536;
  const {assemble} = coreAssembleOptions(core.module);
  assert.ok(assemble.chain && assemble.pcOffset === 0);
  const memory = {initial:20, maximum:assemble.memoryPages, shared:true};
  // One genuine literal-load leaf. The same register supplies the address
  // and receives the loaded word. The final branch exhausts the budget.
  const caller = [asm.bl(entry, leaf), asm.addi(4, 3, 1), asm.b(entry + 8, exit)];
  if (extra) {
    // CR0.EQ is clear, so the synthetic guest always exits on step six.
    caller[2] = asm.bc(4, 2, entry + 8, exit);
    for (let i = 1; i < extra; ++i)
      caller.push(asm.addi(7, 7, i), asm.beq(entry + (caller.length + 1)*4, exit));
    caller.push(asm.b(entry + caller.length*4, exit));
  }
  const load = [asm.lis(3, 0x8010), asm.lwz(3, 3, 0), asm.blr()];
  // Exercise a nontrivial module dispatch table without adding executed
  // instructions or helper imports to the measured edge.
  const programs = [[entry, caller], [leaf, load]];
  for (let j = 0; j < neighbors; ++j) {
    const at = cold + 512*j;
    const neighbor = [];
    for (let i = 0; i < 20; ++i)
      neighbor.push(asm.addi(7, 7, i + 1), asm.beq(at + 8*i + 4, exit));
    neighbor.push(asm.b(at + 160, exit));
    programs.push([at,neighbor]);
  }
  const originals = [];
  for (const [at, words] of programs) {
    const job = await translate(words.map(w => w >>> 0), {entry:at});
    assert.ok(job.fragment && job.packet);
    originals.push(job.fragment);
  }
  const owners = claimEntries(originals);
  const lowering = new WebAssembly.Module(readFileSync(worker));
  const batch = new BatchPipeline(lowering);
  const lowered = owners.map(f => batch.lower(f));
  assert.ok(batch.report().changed > 0);
  assert.deepEqual(lowered[0].entries, [entry, lr, ...Array.from({length:extra}, (_, i) => entry + 12 + i*8)]);
  assert.deepEqual(lowered[1].entries, [leaf]);
  const calls = lowered.flatMap(f => f.relocs.filter(r => r.kind === 'call'));
  assert.deepEqual(calls.map(r => r.targetPc), [leaf]);
  const entries = owners.flatMap((f, i) => f.entries.map(at => [at, i])).sort(([a], [b]) => a - b);
  assert.equal(entries.length, 3 + 21 * neighbors + extra);

  const seed = new Uint32Array(248);
  seed[37] = msr;
  new DataView(seed.buffer).setUint32(176 * 4, word, false);
  function reset() {
    core.loadState(seed, entry);
    core.setDowncount(budget);
  }
  reset();
  // Dolphin stores CR0 in lazy comparison form. Zero-filled storage
  // would set EQ, despite the zero bits in the architectural seed.
  const cr = Array.from(new Uint32Array(core.module.HEAPU8.buffer, base + 672, 2));
  assert.notEqual(cr[0], 0);
  // The capped tail propagates the guest return after step four. The
  // normal call consumes the same return and executes its continuation.
  const step = () => assert.equal(core.interpretOne(), 0);
  for (let i = 0; i < 4; ++i) step();
  const capped = snapshot();
  step();
  step();
  const complete = snapshot();
  const cases = [0, 1, 63, 64, 65].map(depth => {
    const ref = depth >= 64 ? capped : complete;
    return {depth, status:depth >= 64 ? 3 : 0, pc:ref[47], downcount:ref[249], r3:ref[3], r4:ref[4]};
  });
  assert.deepEqual([capped[47], capped[34], capped[249], capped[3], capped[4]], [lr, lr, 2, word, 0]);
  assert.deepEqual([complete[47], complete[34], complete[249], complete[3], complete[4]],
    [exit, lr, 0, word, word + 1]);

  const modules = [];
  let proof;
  const modes = privateReturn ? ['original', 'copy', 'budget'] : ['original', 'cap', 'normal'];
  for (const mode of modes) {
    let arm = lowered.slice(), link = assembleRegion;
    if (privateReturn && mode !== 'original') {
      const binding = {original:owners[0],lowering};
      const edit = privateReturn.build(arm,entry,mode,binding);
      assert.equal(edit?.caller,0);
      if (extra === 60) {
        assert.ok(edit.relocated);
        assert.equal(privateReturn.build(arm,entry,mode),null);
        const {code} = arm[0];
        const drift = arm.with(0,{...arm[0],code:code.with(-1,0)});
        assert.throws(() => privateReturn.build(drift,entry,mode,binding));
      }
      arm = edit.fragments;
      link = privateReturn.assembleSplit;
      if (mode === 'budget') {
        proof = edit.edits;
        // Keep the diagnostic out of every browser tier comparison.
        // Scratch space lies between the state and the relocated RAM.
        const markerBase = 0x1c000;
        const marked = link(markReturn(edit,markerBase,instrumentSites),{...assemble,fragmentEntries:true});
        isolated(patchRegionHeap(marked.bytes,heap),memory,entry,lr,cases,cr,markerBase);
      }
    } else if (mode !== 'original') {
      arm[0] = normalFirst(census, mode)(owners[0], lowered[0], entry);
      assert.equal(arm[0]?.code.length, lowered[0].code.length);
    }
    const unit = link(arm, {...assemble, fragmentEntries:true});
    assert.deepEqual(unit.entries, entries);
    assert.deepEqual(unit.helpers, ['read_u32']);
    assert.deepEqual([unit.hintsDropped, unit.hintsConflicting], [0, 0]);
    const handle = core.compile(unit.bytes);
    assert.ok(handle > 0);
    reset();
    assert.equal(core.runRegion(handle), 0);
    assert.deepEqual(snapshot(), complete);
    assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0);
    const bytes = patchRegionHeap(unit.bytes, heap);
    const [ramBase, l1Base] = owners[0].heapBases;
    assert.deepEqual(patchRegionHeap(bytes, {ramBase, l1Base}), unit.bytes);
    isolated(bytes, memory, entry, lr, cases, cr);
    for (const prior of modules) {
      if (!privateReturn) assert.equal(bytes.length, prior.bytes.length);
      assert.notDeepEqual(bytes, prior.bytes);
    }
    modules.push({mode, bytes});
  }
  if (privateReturn) {
    const {verifyReturnGroup} = await import('./private-return-link.mjs');
    const [original,copy,fast] = modules.map(m => m.bytes);
    const edge = {caller:0,callee:1,ordinal:0};
    const indices = verifyReturnGroup(original,copy,fast,edge,proof);
    assert.deepEqual(indices,{callerIndex:5,publicIndex:6,privateIndex:5+owners.length});
    for (const wrong of [{ordinal:1},{callee:2},{caller:1},{caller:2}])
      assert.throws(() => verifyReturnGroup(original,copy,fast,{...edge,...wrong},proof));
    assert.throws(() => verifyReturnGroup(original,fast,copy,edge,proof));
    assert.throws(() => verifyReturnGroup(original,copy,fast,edge,{...proof,at:proof.at+1}));
  }
  // One helper and chain import, then dispatcher, inner and exit stub.
  return {modules, memory, state, entry, lr, budget, word, wordAt,
    labels:entries.length, cr, extra, indices:{caller:5,leaf:6,privateCall:proof?.call}, cases};
}
