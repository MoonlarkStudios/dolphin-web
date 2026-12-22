// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';
import {BatchPipeline, CheckedBatch, RegionPipeline} from './pipeline.js';

const file = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const order = ['guards', 'registers', 'branches', 'repeat', 'tables'];
const sites = fragment => fragment.relocs.map(r => r.offset).sort((a, b) => a - b);

// Observe intermediate publications directly, before JS remaps the sites or
// the next stage reuses the buffers. The expected bytes, probes and counters
// come from running the standalone exports on each preceding result.
export function checkPublications(module, source, expectedMask) {
  const offsets = sites(source);
  const expected = [];
  let current = source, mask = 0;
  for (const [i, pass] of order.entries()) {
    let probe;
    const standalone = new RegionLowering(module, (fragment, offset) => {
      probe = offset;
      return fragment;
    }, pass);
    const next = standalone.lower(current);
    if (next === current) continue;
    const s = standalone.report();
    mask |= 1 << i;
    expected.push({code:next.code, offsets:sites(next), args:[s.removedLoads, s.foldedAdds, probe,
      s.redirected ?? 0, s.guards ?? 0, s.tables ?? 0, 0, s.repeats ?? 0, s.carried ?? 0, 0, 0, 0, 0]});
    current = next;
  }
  assert.equal(mask, expectedMask);
  let pointers;
  const actual = [];
  const {memory, batch_v1:batch} = new WebAssembly.Instance(module, {region:{
    read(code, reloc) {
      assert.equal(pointers, undefined, 'extra batch read');
      pointers = [code, reloc];
      new Uint8Array(memory.buffer, code, source.code.length).set(source.code);
      new Uint32Array(memory.buffer, reloc, offsets.length).set(offsets);
    },
    publish(code, length, reloc, ...args) {
      assert.deepEqual([code, reloc], pointers);
      actual.push({code:new Uint8Array(memory.buffer, code, length).slice(),
        offsets:[...new Uint32Array(memory.buffer, reloc, offsets.length)], args});
    }
  }}).exports;
  assert.equal(batch(source.code.length, offsets.length), expectedMask);
  assert.equal(Boolean(pointers), source.code.length > 0 && source.code.length <= 262144 && offsets.length <= 16384);
  assert.deepEqual(actual, expected);
  return current;
}

// Keep an independently compiled worker available for byte-stable
// preparation changes. The ordinary per-pass oracle shares the current
// lowering implementation with the batch under test.
export function pinnedBatch(record) {
  const pinned = process.env.DOLPHIN_REFERENCE_WORKER;
  if (!pinned) return;
  const original = [];
  const control = new BatchPipeline(new WebAssembly.Module(readFileSync(pinned)), record(original));
  return (source, candidate, probes, batch, name) => {
    assert.deepEqual(control.lower(source), candidate, name);
    assert.deepEqual(original.splice(0), probes, name);
    assert.deepEqual(control.report(), batch.report(), name);
  };
}

export function checkBatch({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(file));
  const referenceProbes = [], batchProbes = [];
  const record = probes => (fragment, offset, pass) => {
    probes.push({offset, pass});
    return fragment;
  };
  const compare = pinnedBatch(record);
  const reference = new RegionPipeline(module, record(referenceProbes));
  const batch = new BatchPipeline(module, record(batchProbes));
  const checkedProbes = [];
  const checked = new CheckedBatch(module, record(checkedProbes));
  const address = core.module._malloc(8) >>> 0;
  assert.ok(address && address % 8 === 0);
  const reached = new Set();
  let cases = 0;

  function compile(name, words, expectedMask) {
    const input = new Uint32Array(248);
    input[3] = 0xfffffffc;
    input[4] = 0x12345678;
    input[5] = 0x80100000;
    input[35] = 3;
    input[37] = 0x2032;
    input.set([0x803f, 0x55667788], 176);
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + words.length * 4]], mask});
    assert.ok(source, name);
    const original = structuredClone(source);
    const standalone = checkPublications(module, source, expectedMask);
    const previous = reference.lower(source);
    const candidate = batch.lower(source);
    compare?.(source, candidate, batchProbes, batch, name);
    assert.deepEqual(checked.lower(source), candidate, name);
    assert.deepEqual(checkedProbes.splice(0), batchProbes, name);
    assert.deepEqual(checked.report(), {...batch.report(), matched:batch.report().fragments}, name);
    assert.deepEqual(source, original, name);
    assert.deepEqual(previous, standalone, name);
    assert.deepEqual(candidate, previous, name);
    assert.equal(candidate !== source, expectedMask !== 0, name);
    assert.deepEqual(batch.report(), reference.report(), name);
    const probes = batchProbes.splice(0);
    assert.deepEqual(probes, referenceProbes.splice(0), name);
    assert.deepEqual(probes.map(p => p.pass), order.filter((_, i) => expectedMask & (1 << i)).slice(-1), name);
    const handles = [source, previous, candidate].map(f => cppRegion(f));
    if (probes.length) {
      const [{offset, pass}] = probes;
      const edge = pass === 'repeat' && candidate.code[offset] === 0x0d;
      handles.push(cppRegion(instrumentSites({...candidate, sites:[{offset, address, edge}]})));
      assert.equal(new Set(handles).size, 4, name);
    }

    return (steps, hits, {start = 0, budget = 100, eq = false, fp = true, base = 0x80100000} = {}) => {
      input[5] = base;
      input[32] = eq ? 0x20000000 : 0;
      input[37] = fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const counter = new BigUint64Array(core.module.HEAPU8.buffer, address, 1);
        counter[0] = 0n;
        const label = [name, start, budget, eq, fp, i].join(' ');
        assert.equal(core.runRegion(handle), fp ? 0 : 1, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.equal(counter[0], i === 3 ? BigInt(hits) : 0n, label);
        if (counter[0]) reached.add(probes[0].pass);
      }
      ++cases;
    };
  }

  try {
    const {addi, b, bc, beq} = asm;
    const far = pc + 512, exit = far + 16;
    const lfs = (48 << 26) | (1 << 21) | (5 << 16);
    const stfd = (54 << 26) | (1 << 21) | (5 << 16) | 8;
    const loop = at => [lfs, stfd, addi(4, 4, -3), bc(16, 0, at + 12, at),
      addi(7, 4, 3), b(at + 20, exit)];

    compile('unchanged', [b(pc, exit)], 0)(1, 0);
    compile('load', [lfs, b(pc + 4, exit)], 1)(2, 1);
    compile('add', [addi(4, 3, -5), b(pc + 4, exit)], 2)(2, 1);
    const branch = compile('branch', [addi(3, 3, 3), beq(pc + 4, exit),
      addi(4, 3, 1), b(pc + 12, exit + 4)], 0b00110);
    branch(2, 1, {eq:true});
    branch(4, 0);
    branch(2, 0, {eq:true, budget:2});
    const memory = compile('loop', [addi(3, 3, 1), b(pc + 4, pc + 8), ...loop(pc + 8)], 0b01011);
    memory(16, 2);
    memory(14, 2, {start:8, base:0x00100000});
    memory(2, 0, {fp:false});

    // Exercise all five publications including growth followed by
    // compaction. Interior entries can skip the prefix or bypass the table.
    const words = [];
    for (let i = 0; i < 7; ++i) words.push(addi(3, 3, -1 - i), beq(pc + 8 * i + 4, far));
    words.push(...loop(pc + 56));
    while (words.length < 128) words.push(0);
    words.push(addi(7, 3, -15), b(far + 4, exit));
    const sparse = compile('all stages', words, 0b11111);
    sparse(28, 1);
    sparse(28, 1, {base:0x00100000});
    sparse(4, 1, {eq:true});
    sparse(2, 1, {budget:2});
    sparse(14, 1, {start:56});
    sparse(14, 1, {fp:false});
    sparse(2, 0, {start:512});
    assert.deepEqual([...reached], order);
    console.log('Dolphin batch comparisons', {fprf, cases, ...batch.report()});
  } finally {
    core.module._free(address);
  }
}
