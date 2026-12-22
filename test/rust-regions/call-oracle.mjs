// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {censusPath} from './routes.mjs';

// A marked head can still find a block or reject FP. A marked miss
// produces status 3 only under a pending guest call. The outermost
// runRegion maps an unmatched return to normal dispatch (status 0).
export function checkCalls({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(censusPath));
  const probe = createCensus(core.module, module, instrumentFragment, 'calls');
  const empty = {activations:0, marked:0, fpRejected:0, missed:0, returned:0,
    capped:0, invoked:0, propagated:0, mismatched:0, resumed:0, redispatched:0,
    stub:0, small:0, smallResumed:0, stubResumed:0};
  const exit = pc + 1024;
  let cases = 0, fragments = 0;

  // Translate adjacent ranges independently. Ownership can be narrower
  // than the set of labels reachable through a fragment's own head.
  function compile(name, groups, entryOnly = false) {
    const input = new Uint32Array(248);
    input[5] = 0x80100000;
    input[34] = exit;
    input[37] = 0x2032;
    input[176] = 0x803f;
    core.load(pc, bigEndian(groups.flat()));
    core.loadState(input, pc);
    let at = pc;
    const source = groups.map(words => {
      const start = at;
      at += 4 * words.length;
      const f = core.translate(start, {ranges:[[start, at]], mask});
      assert.ok(f, name);
      return entryOnly ? {...f, entries:[f.entry]} : f;
    });
    const original = structuredClone(source);
    const control = cppRegion(...source);
    const marked = probe.instrumentGroup(source);
    assert.deepEqual(source, original, name);
    assert.equal(marked.length, source.length, name);
    for (const [i, f] of marked.entries()) {
      assert.notEqual(f, source[i], name);
      assert.deepEqual(f.entries, source[i].entries, name);
    }
    const counted = cppRegion(...marked);
    assert.notEqual(counted, control, name);
    fragments += source.length;

    return (steps, counts, {start = 0, budget = 100, target = exit, eq = false,
      fp = true, status = 0, trap = false} = {}) => {
      input[6] = target;
      input[32] = eq ? 0x20000000 : 0;
      input[37] = trap ? 0x6032 : fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(input, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), Number(trap && i === steps - 1), name);
      const reference = snapshot();
      for (const handle of [control, counted]) {
        reset();
        const label = [name, steps, start, budget, eq, fp, trap, handle === counted].join(' ');
        const before = probe.snapshot();
        assert.equal(core.runRegion(handle), trap ? 3 : status, label);
        assert.deepEqual(snapshot(), reference, label);
        assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        const hits = difference(before, probe.snapshot(), 'calls');
        assert.deepEqual(hits, handle === control ? empty : {...empty, activations:1, ...counts}, label);
      }
      ++cases;
    };
  }

  try {
    assert.deepEqual(probe.snapshot(), empty);
    const {addi, b, beq, bl, blr} = asm;
    const inc = addi(7, 7, 1);
    const caller = [inc, bl(pc + 4, pc + 16), addi(4, 7, 1), b(pc + 12, exit)];
    const leaf = [addi(7, 7, 4), blr()];
    const returned = {marked:1, missed:1, returned:1};
    const matched = {...returned, activations:2, small:1, smallResumed:1};

    // Only the split version issues a Wasm call. Exhausting the caller
    // budget prevents the call. Exhausting the callee budget prevents
    // even the return mark and propagates 0 through the pending call.
    compile('internal return', [[...caller, ...leaf]])(6, {marked:1});
    const call = compile('direct call', [caller, leaf]);
    call(6, matched);
    call(2, {}, {budget:2});
    call(4, {activations:2, small:1, propagated:1}, {budget:3});
    call(2, {marked:1, missed:1}, {start:16});
    call(2, {}, {start:8});
    const beqlr = 0x4d820020;
    const conditional = compile('conditional return', [[inc, beqlr, inc, b(pc + 12, exit)]]);
    conditional(2, {marked:1, missed:1}, {eq:true});
    conditional(4, {});

    // A local return re-enters its own head with the flag set. A matched
    // call instead clears the flag before retrying the FP gate at the head.
    const lfs = (48 << 26) | (1 << 21) | (5 << 16);
    const fpCaller = [...caller.slice(0, 2), lfs, caller[3]];
    const internal = compile('internal FP return', [[...fpCaller, ...leaf]]);
    internal(6, {marked:1});
    internal(4, {marked:1, fpRejected:1}, {fp:false, status:1});
    const guarded = compile('guarded continuation', [fpCaller, leaf]);
    guarded(6, matched);
    guarded(4, {...matched, redispatched:1}, {fp:false, status:1});
    const imported = compile('FP callee', [caller, [lfs, blr()]]);
    imported(6, {...returned, activations:2, invoked:1, resumed:1});
    imported(2, {activations:2, invoked:1, propagated:1}, {fp:false, status:1});

    // The same call relocation names a secondary entry, then an unowned
    // label. This assembler's unchained exit stub always returns 0.
    const secondary = [[inc, bl(pc + 4, pc + 20), ...caller.slice(2)], [beq(pc + 16, exit), ...leaf]];
    compile('owned interior target', secondary)(6, matched);
    compile('unowned interior target', secondary, true)(2, {stub:1, propagated:1});

    // The callee has no imports or external edges, but its original body
    // exceeds the small-call byte limit. Every jump here is local.
    const large = [];
    for (let i = 0; i < 32; ++i) large.push(inc, b(pc + 20 + 8 * i, pc + 24 + 8 * i));
    compile('large callee', [caller, [...large, ...leaf]])(70,
      {...returned, activations:2, invoked:1, resumed:1});

    // The innermost blr can match the inner caller, skip to the outer
    // caller, or miss both. One generated 3 can unwind multiple frames.
    const middle = [inc, bl(pc + 20, pc + 32), inc, b(pc + 28, exit)];
    const mtlr6 = (31 << 26) | (6 << 21) | (8 << 16) | (467 << 1);
    const nested = compile('nested return', [caller, middle, [mtlr6, blr()]]);
    const both = {activations:3, invoked:1, small:1};
    nested(8, {...both, ...returned, smallResumed:1, propagated:1}, {target:pc + 24});
    nested(8, {...both, ...returned, mismatched:1, resumed:1}, {target:pc + 8});
    nested(6, {...both, ...returned, mismatched:2});
    nested(6, {...both, propagated:2}, {budget:5});

    // A trapped helper propagates 2 through both calls. The outer harness
    // reports the interpreter exception as 3, with zero guest returns.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    compile('nested exception', [caller, middle, [inc, mfmsr, blr()]])(6,
      {activations:3, invoked:2, propagated:2}, {trap:true});

    // Two-cycle blocks call each other. The 65th transfer must be a
    // return_call, followed by a budget exit before the next transfer.
    const recursive = compile('depth cap', [caller, [inc, bl(pc + 20, pc), inc, b(pc + 28, exit)]]);
    recursive(132, {activations:66, capped:1, invoked:64, propagated:64}, {budget:132});
    const report = probe.report();
    assert.equal(report.fragments, fragments);
    assert.equal(report.inspected, fragments);
    assert.equal(report.sites.activations, fragments);
    const counts = probe.snapshot();
    for (const [key, value] of Object.entries(counts)) {
      if (key === 'stubResumed') assert.equal(value, 0);
      else assert.ok(value > 0, key);
    }
    console.log('Dolphin call comparisons', {fprf, cases, counts});
  } finally {
    probe.release();
  }
}
