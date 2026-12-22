// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {censusPath} from './routes.mjs';

const scratch = 0x8010_0000;

// A block is counted at entry, even if it exhausts the budget or a
// helper stops it. Each recognized word access counts at its own guard.
export function checkEffects({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(censusPath));
  const probe = createCensus(core.module, module, instrumentFragment, 'effects');
  const empty = {activations:0, other:0, static:0, call:0, jump:0, linked:0, returns:0,
    indirect:0, isolated:0, first:0, same:0, different:0};
  const exit = pc + 256;
  let cases = 0;

  function compile(name, words, split) {
    const input = new Uint32Array(248);
    input[34] = exit;
    input[37] = 0x2032;
    input.set([0x78563412, 0x11223344, 0xabcdef01, 0x12345678, 0x08001080], 176);
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const translate = (start, end) => {
      const fragment = core.translate(pc + start, {ranges:[[pc + start, pc + end]], mask});
      assert.ok(fragment, name);
      return fragment;
    };
    const end = words.length * 4;
    const fragments = split ? [translate(0, split), translate(split, end)] : [translate(0, end)];
    const control = cppRegion(...fragments);
    const counted = cppRegion(...fragments.map(fragment => {
      const marked = probe.instrument(fragment);
      assert.notEqual(marked, fragment, name);
      return marked;
    }));
    assert.notEqual(control, counted, name);

    return (steps, expected, {start = 0, budget = 100, eq = false,
      base = scratch, target = exit, trap = false} = {}) => {
      input[3] = base;
      input[6] = target;
      input[8] = base + 16;
      input[32] = eq ? 0x20000000 : 0;
      input[37] = trap ? 0x6032 : 0x2032;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), Number(trap && i === steps - 1), name);
      const reference = snapshot();
      for (const handle of [control, counted]) {
        reset();
        const label = [name, start, budget, eq, trap, handle === counted].join(' ');
        const before = probe.snapshot();
        assert.equal(core.runRegion(handle), trap ? 3 : 0, label);
        assert.deepEqual(snapshot(), reference, label);
        const actual = difference(before, probe.snapshot(), 'effects');
        assert.deepEqual(actual, handle === control ? empty : {...empty, activations:1, ...expected}, label);
      }
      ++cases;
      return reference;
    };
  }

  try {
    assert.deepEqual(probe.snapshot(), empty);
    const {addi, b, beq, lwz} = asm;
    const increment = addi(7, 7, 1);
    const branch = compile('conditional', [increment, beq(pc + 4, pc), increment, b(pc + 12, exit)]);
    branch(6, {static:3}, {eq:true, budget:5});
    branch(4, {static:1, jump:1});
    branch(2, {static:1}, {budget:2});

    // Separate fragments force a real Wasm call. After blr, a continuation
    // in the first fragment runs without a third activation.
    const call = compile('call', [increment, asm.bl(pc + 4, pc + 16),
      addi(4, 7, 1), b(pc + 12, exit), addi(7, 7, 4), asm.blr()], 16);
    call(6, {activations:2, call:1, returns:1, jump:1});
    call(2, {call:1}, {budget:2});
    call(4, {activations:2, call:1, returns:1}, {budget:3});
    call(2, {returns:1}, {start:16});

    const beqlr = 0x4d820020;
    const ret = compile('conditional return', [increment, beqlr, increment, b(pc + 12, exit)]);
    ret(2, {returns:1}, {eq:true});
    ret(4, {returns:1, jump:1});
    compile('linked CTR', [asm.mtctr(6), asm.bctrl()])(2, {linked:1});
    const indirect = compile('CTR', [asm.mtctr(6), asm.bctr()]);
    indirect(2, {indirect:1});
    indirect(4, {indirect:2}, {target:pc, budget:6});

    // The mfmsr system fallback can rewrite NPC, so even the normal path
    // lacks the required static tail. In user mode it traps before beq.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const opaque = compile('system', [increment, mfmsr, beq(pc + 8, exit)]);
    opaque(3, {other:1});
    opaque(2, {other:1}, {trap:true});

    // r3 uses offsets 0,4,4,0. The second 4 differs from the first
    // displacement too. A second base and unrelated ADDI interleave.
    // Changing r3 itself starts a new version with one isolated access.
    const stw = (s, a, off) => (36 << 26) | (s << 21) | (a << 16) | off;
    const words = compile('stable bases', [lwz(4, 3, 0), lwz(5, 8, 0), addi(4, 4, 1),
      stw(4, 3, 4), stw(5, 8, 0), lwz(9, 3, 4), lwz(10, 3, 0),
      addi(3, 3, 8), lwz(6, 3, 0), b(pc + 36, exit)]);
    const counts = {jump:1, isolated:1, first:2, same:2, different:2};
    assert.equal(words(10, counts)[177], 0x79563412);
    words(10, counts, {base:scratch + 0x40000000, budget:1});
    words(10, counts, {base:0x00100000});

    // The second load assigns r3 from memory (scratch + 8). The final
    // load aliases its own base and must not join the new group.
    compile('base overwrite', [lwz(4, 3, 0), lwz(3, 8, 0), lwz(5, 3, 0),
      lwz(3, 3, 4), b(pc + 16, exit)])(5, {jump:1, isolated:3});
    // A privilege check has an arm that reloads cached GPRs. Even if
    // that arm never runs, it splits this version of r3. A trap also
    // prevents the later pair from contributing any dynamic accesses.
    const stopped = compile('helper between words', [lwz(4, 3, 0), mfmsr,
      lwz(5, 3, 4), lwz(6, 3, 0), beq(pc + 16, exit)]);
    stopped(5, {other:1, isolated:1, first:1, different:1});
    stopped(2, {other:1, isolated:1}, {trap:true});
    const boundary = compile('block boundary', [lwz(4, 3, 0), beq(pc + 4, exit),
      lwz(5, 3, 0), b(pc + 12, exit)]);
    boundary(4, {static:1, jump:1, isolated:2});
    boundary(2, {static:1, isolated:1}, {eq:true});
    boundary(2, {jump:1, isolated:1}, {start:8});
    const report = probe.report();
    assert.equal(report.inspected, report.fragments);
    assert.equal(report.sites.activations, report.inspected);
    assert.ok(Object.values(probe.snapshot()).every(value => value > 0));
    console.log('Dolphin effect comparisons', {fprf, cases, counts:probe.snapshot()});
  } finally {
    probe.release();
  }
}
