// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createCensus, difference} from './census.js';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {censusPath} from './routes.mjs';

// An external miss, a forward branch, a real backedge and a memory helper.
// Each fixture has a known block count and exits under its original budget.
export function checkCensus({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(censusPath));
  let cases = 0;
  for (const pass of ['census','flow']) {
    const probe = createCensus(core.module, module, instrumentFragment, pass);
    const empty = probe.snapshot();
    assert.equal(Object.keys(empty).length, 12);
    assert.ok(Object.values(empty).every(n => n === 0));
    const bad = {code:Uint8Array.of(0, 0x0b)};
    assert.equal(probe.instrument(bad), bad);

    function compare(words, {steps, budget, taken, start = 0, address = 0x80100000, counts}) {
      const input = new Uint32Array(248);
      input[3] = address;
      input[32] = taken ? 0x20000000 : 0;
      input[37] = 0x2032;
      input[176] = 0x78563412;
      core.load(pc, bigEndian(words));
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      const original = core.translate(pc, {ranges:[[pc, pc + words.length * 4]], mask});
      assert.ok(original, 'Missing C++ census fixture');
      const marked = probe.instrument(original);
      assert.notEqual(marked, original);
      const handles = [cppRegion(original), cppRegion(marked)];
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const before = probe.snapshot();
        assert.equal(core.runRegion(handle), 0);
        assert.deepEqual(snapshot(), expected);
        const observed = difference(before, probe.snapshot());
        const hits = {...empty, activations:1, heads:1, blocks:1, ...counts};
        if (pass === 'flow') Object.assign(hits, {mem1:0, swap32:0, calls:0});
        if (i) {
          assert.ok(observed.lookups >= hits.heads);
          hits.lookups = observed.lookups; // Dense or sparse dispatch.
        }
        assert.deepEqual(observed, i ? hits : empty);
      }
      ++cases;
    }

    try {
      const entry = asm.addi(7, 3, 4);
      const words = [entry, asm.beq(pc + 4, pc + 132), asm.lwz(4, 3, 0), asm.b(pc + 12, pc + 128)];
      compare(words, {steps:4, budget:3, counts:{blocks:2, mem1:1, swap32:1}});
      compare(words, {steps:2, budget:1, start:8, address:0x100000, counts:{mem1:1, calls:1}});
      compare(words, {steps:2, budget:3, taken:true, counts:{heads:2, misses:1}});
      compare(words, {steps:2, budget:2, counts:{}});
      compare([asm.addi(3, 3, 1), asm.beq(pc + 4, pc), asm.addi(4, 3, 1), words[3]],
        {steps:6, budget:5, taken:true, counts:{heads:3, blocks:3}});
      const summary = probe.report();
      assert.equal(summary.inspected, 5);
      assert.equal(summary.fragments, 6);
      assert.equal(summary.sites.activations, summary.inspected);
      assert.equal(summary.sites.blocks, 10);
    } finally {
      probe.release();
    }
  }
  const words = createCensus(core.module, module, instrumentFragment, 'words');
  // Same-base load/load, load/store of the same word, store/store,
  // store/load and load/store of a different word. The last two loads
  // change the base, then overwrite it. Neither continues the run.
  const store = (s, offset) => (36 << 26) | (s << 21) | (3 << 16) | offset;
  const body = [asm.lwz(4, 3, 0), asm.lwz(5, 3, 4), store(5, 8), store(4, 12),
    asm.lwz(6, 3, 16), store(5, 20), asm.lwz(7, 8, 0), asm.lwz(8, 8, 4), asm.b(pc + 32, pc + 128)];
  try {
    for (const base of [0x80100000, 0xc0100000, 0x00100000]) {
      const input = new Uint32Array(248);
      input[3] = input[8] = base;
      input[37] = 0x2032;
      input.set([0x78563412, 0xfedcba98], 176);
      core.load(pc, bigEndian(body));
      const reset = () => {
        core.loadState(input, pc);
        core.setDowncount(1);
      };
      reset();
      const original = core.translate(pc, {ranges:[[pc, pc + body.length * 4]], mask});
      assert.ok(original, 'Missing C++ word fixture');
      const counted = words.instrument(original);
      assert.notEqual(counted, original);
      const handles = [cppRegion(original), cppRegion(counted)];
      assert.notEqual(handles[0], handles[1]);
      reset();
      for (let step = 0; step < body.length; ++step) assert.equal(core.interpretOne(), 0);
      const expected = snapshot();
      for (const handle of handles) {
        reset();
        const before = words.snapshot();
        assert.equal(core.runRegion(handle), 0);
        assert.deepEqual(snapshot(), expected);
        const counts = difference(before, words.snapshot(), 'words');
        if (handle === handles[0]) assert.ok(Object.values(counts).every(n => n === 0));
        else assert.deepEqual(counts, {activations:1, other:1, first:2, loads:1, stores:1, copies:1, mixed:2});
      }
      ++cases;
    }
  } finally {
    words.release();
  }
  console.log('Dolphin census comparisons', {fprf, cases});
}
