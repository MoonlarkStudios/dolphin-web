// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {censusPath} from './routes.mjs';

// Count the selected exit even when its block exhausts the CPU budget.
// A backward edge's class depends on the static path back to the source,
// including when the slice starts at that source and never runs the path.
export function checkLoops({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(censusPath));
  const probe = createCensus(core.module, module, instrumentFragment, 'loops');
  const empty = {activations:0, opaque:0, external:0, forward:0, self:0, pair:0, short:0, long:0, backward:0};
  const exit = pc + 256;
  let cases = 0;

  function compile(name, words, entries) {
    const input = new Uint32Array(248);
    input[3] = 0xfffffffe;
    input[37] = 0x2032;
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source, name);
    assert.deepEqual(source.entries, entries.map(offset => pc + offset), name);
    const control = cppRegion(source);
    const marked = probe.instrument(source);
    assert.notEqual(marked, source, name);
    const handles = [control, cppRegion(marked)];
    assert.notEqual(handles[0], handles[1], name);

    return (steps, counts, {start = 0, budget = 100, eq = false, target = exit} = {}) => {
      input[6] = target;
      input[32] = eq ? 0x20000000 : 0;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const label = [name, start, budget, eq, i].join(' ');
        const before = probe.snapshot();
        assert.equal(core.runRegion(handle), 0, label);
        assert.deepEqual(snapshot(), expected, label);
        const hits = difference(before, probe.snapshot(), 'loops');
        assert.deepEqual(hits, i ? {...empty, activations:1, ...counts} : empty, label);
      }
      ++cases;
    };
  }

  try {
    assert.deepEqual(probe.snapshot(), empty);
    const increment = asm.addi(3, 3, 1);
    // Both arms of the final conditional leave the fragment. This keeps
    // the constant NPC tail instead of an external b's return_call.
    const self = compile('self', [increment, asm.beq(pc + 4, pc),
      asm.addi(4, 3, 1), asm.beq(pc + 12, exit)], [0, 8]);
    self(2, {self:1}, {eq:true, budget:2});
    self(6, {self:3}, {eq:true, budget:5});
    self(2, {forward:1}, {budget:2});
    self(4, {forward:1, external:1});
    self(2, {external:1}, {start:8});

    for (const [hops, kind] of [[1, 'pair'], [2, 'short'], [3, 'short'], [4, 'long'], [5, 'long']]) {
      const starts = Array.from({length:hops + 1}, (_, i) => 8 * i);
      const words = starts.flatMap(at => [increment,
        at === 8 * hops ? asm.beq(pc + at + 4, pc) : asm.b(pc + at + 4, pc + at + 8)]);
      const run = compile(kind + ' ' + hops, words, starts);
      run(words.length, {forward:hops, [kind]:1}, {eq:true, budget:words.length});
      run(2 * words.length, {forward:2 * hops, [kind]:2}, {eq:true, budget:2 * words.length});
      run(2, {[kind]:1}, {start:8 * hops, eq:true, budget:2});
      run(4, {[kind]:1, forward:1}, {start:8 * hops, eq:true, budget:4});
      run(words.length, {forward:hops, external:1});
    }

    // The translator emits the taken target first. The other arm jumps
    // to that earlier body, which exits without a path back to its sibling.
    const sibling = compile('sibling', [increment, asm.beq(pc + 4, pc + 16),
      increment, asm.b(pc + 12, pc + 16), increment, asm.beq(pc + 20, exit)], [0, 16, 8]);
    sibling(6, {forward:1, backward:1, external:1});
    sibling(4, {forward:1, external:1}, {eq:true});
    sibling(2, {backward:1}, {start:8, budget:2});

    // bctr's computed NPC is opaque even when it points to this block.
    // The pinned core charges three cycles per mtctr / bctr pair.
    const indirect = compile('bctr', [asm.mtctr(6), asm.bctr()], [0]);
    indirect(2, {opaque:1});
    indirect(4, {opaque:2}, {target:pc, budget:6});
    const report = probe.report();
    assert.equal(report.fragments, 8);
    assert.equal(report.inspected, report.fragments);
    assert.equal(report.sites.activations, report.inspected);
    console.log('Dolphin loop census comparisons', {fprf, cases, counts:probe.snapshot()});
  } finally {
    probe.release();
  }
}
