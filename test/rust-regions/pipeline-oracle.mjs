// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionPipeline} from './pipeline.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const order = ['guards', 'registers', 'branches', 'repeat', 'tables'];
const scratch = 0x8010_0000;

export function checkPipeline({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionPipeline(module);
  const address = core.module._malloc(16) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 2);
  const callbacks = [];
  const reached = Object.fromEntries(order.map(pass => [pass, 0]));
  let cases = 0, calls = 0;

  // Only the last successful edit has an offset in the final body.
  // Count actual taken backedges and imported helpers independently.
  const marked = new RegionPipeline(module, (fragment, offset, pass) => {
    callbacks.push(pass);
    const op = fragment.code[offset];
    if (pass === 'repeat') assert.ok(op === 0x0c || op === 0x0d);
    if (pass === 'tables') assert.equal(op, 0x0e);
    const sites = [{offset, address, edge:pass === 'repeat' && op === 0x0d}];
    for (const r of fragment.relocs) {
      if (r.kind !== 'import') continue;
      assert.equal(fragment.code[r.offset - 1], 0x10);
      sites.push({offset:r.offset - 1, address:address + 8, edge:false});
    }
    return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
  });

  function compile(name, words, edits) {
    const input = new Uint32Array(248);
    input[3] = 0xfffffffc;
    input[4] = 0x12345678;
    input[35] = 3;
    input[37] = 0x2032;
    input.set([0x803f, 0x55667788], 176); // float 1.0 and a distinct store destination
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + words.length * 4]], mask});
    assert.ok(source, name);
    const original = structuredClone(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const counted = marked.lower(source);
    const after = plain.report();
    assert.deepEqual(after, marked.report(), name);
    assert.deepEqual(source, original, name);
    assert.equal(candidate !== source, edits.length > 0, name);
    assert.deepEqual(candidate.entries, source.entries, name);
    assert.deepEqual(callbacks.splice(0), edits.slice(-1), name);
    assert.deepEqual(after.stages.map(s => s.pass), order);
    let bytes = after.inputBytes;
    const changed = [];
    for (const [i, stage] of after.stages.entries()) {
      assert.equal(stage.fragments, after.fragments);
      assert.equal(stage.inputBytes, bytes);
      const delta = stage.outputBytes - before.stages[i].outputBytes;
      const size = stage.inputBytes - before.stages[i].inputBytes;
      if (stage.changed > before.stages[i].changed) {
        changed.push(stage.pass);
        assert.ok(stage.pass === 'repeat' ? delta > size : delta < size, name);
      } else assert.equal(delta, size, name);
      bytes = stage.outputBytes;
    }
    assert.equal(bytes, after.outputBytes);
    assert.deepEqual(changed, edits, name);
    const handles = [cppRegion(source), cppRegion(candidate), cppRegion(counted)];

    return (steps, visits, {start = 0, eq = false, fp = true, budget = 100,
      base = scratch, status = 0, helpers = 0} = {}) => {
      input[5] = base;
      input[32] = eq ? 0x20000000 : 0;
      input[37] = fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let step = 0; step < steps; ++step) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        hits.fill(0n);
        const label = [name, start, budget, eq, fp, i].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.deepEqual([...hits], i === 2 ? [BigInt(visits), BigInt(helpers)] : [0n, 0n], label);
      }
      if (edits.length) reached[edits.at(-1)] += Number(hits[0]);
      calls += Number(hits[1]);
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, beq} = asm;
    const far = pc + 512, exit = far + 16;
    const lfs = (48 << 26) | (1 << 21) | (5 << 16);
    const stfs = (52 << 26) | (1 << 21) | (5 << 16) | 4;
    const stfd = (54 << 26) | (1 << 21) | (5 << 16) | 8;
    const loop = (at, store = stfd) => [lfs, store, addi(4, 4, 3), asm.bc(16, 0, at + 12, at),
      addi(7, 4, 1), b(at + 20, exit)];

    compile('unchanged', [b(pc, exit)], [])(1, 0);
    const guard = compile('load', [lfs, b(pc + 4, exit)], ['guards']);
    guard(2, 1);
    guard(2, 1, {base:0x00100000, helpers:1});
    guard(0, 0, {fp:false, status:1});
    compile('add', [addi(4, 3, 5), b(pc + 4, exit)], ['registers'])(2, 1);
    const branch = compile('branch', [addi(3, 3, 1), beq(pc + 4, exit),
      addi(4, 3, 1), b(pc + 12, exit + 4)], ['registers', 'branches']);
    branch(2, 1, {eq:true});
    branch(4, 0);
    branch(2, 0, {start:8});
    branch(2, 0, {eq:true, budget:2});

    // The gather-pipe helper in stfs reloads NPC. This tail must stay
    // opaque to repeat even when the direct RAM path is taken.
    const gather = compile('gather fallback', [addi(3, 3, 1), b(pc + 4, pc + 8), ...loop(pc + 8, stfs)],
      ['guards', 'registers']);
    assert.equal(gather(16, 1)[177], 0x803f);
    const memory = compile('memory loop', [addi(3, 3, 1), b(pc + 4, pc + 8), ...loop(pc + 8)],
      ['guards', 'registers', 'repeat']);
    assert.equal(memory(16, 2)[178], 0xf03f);
    memory(16, 2, {base:0x00100000, helpers:6});
    memory(14, 2, {start:8});
    memory(2, 0, {budget:2});
    memory(2, 0, {fp:false, status:1});
    memory(0, 0, {start:8, fp:false, status:1});

    // All five stages change this fragment. The repeated block stays
    // inside the table entry, while the distant arm bypasses the table.
    const words = [];
    for (let i = 0; i < 7; ++i) words.push(addi(3, 3, i + 1), beq(pc + 8 * i + 4, far));
    words.push(...loop(pc + 56));
    while (words.length < 128) words.push(0);
    words.push(addi(7, 3, 15), b(far + 4, exit));
    const sparse = compile('sparse loop', words, order);
    for (let i = 0; i <= 7; ++i) sparse(28 - 2 * i, 1, {start:8 * i});
    sparse(2, 1, {start:72});
    sparse(2, 0, {start:512});
    sparse(4, 1, {eq:true});
    sparse(28, 1, {base:0x00100000, helpers:6});
    sparse(2, 1, {budget:2});
    sparse(14, 1, {fp:false, status:1});
    sparse(0, 0, {start:56, fp:false, status:1});

    const report = plain.report();
    assert.equal(report.changed, 6);
    assert.equal(report.refused, 1);
    assert.ok(order.every(pass => reached[pass] > 0));
    console.log('Dolphin pipeline comparisons', {fprf, cases, reached, calls, ...report});
  } finally {
    core.module._free(address);
  }
}
