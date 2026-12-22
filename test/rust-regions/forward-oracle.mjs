// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;

// Count the first redirected edge only when taken. Count real helper and
// guest calls separately to distinguish a slow path from a guard check.
function instrument(fragment, offset, address) {
  const op = fragment.code[offset];
  assert.ok(op === 0x0c || op === 0x0d);
  const sites = [{offset, address, edge:op === 0x0d}];
  for (const r of fragment.relocs) {
    if (r.kind !== 'call' && r.kind !== 'import') continue;
    assert.equal(fragment.code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:address + 8, edge:false});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

export function checkForward({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'forward');
  const address = core.module._malloc(16) >>> 0;
  assert.ok(address && address % 8 === 0);
  const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 2);
  const marked = new RegionLowering(module, (f, at) => instrument(f, at, address), 'forward');
  const exit = pc + 256;
  let cases = 0, reached = 0, calls = 0;

  function compare(name, words, forwarded, paths, split = words.length * 4) {
    const input = new Uint32Array(248);
    for (let r = 0; r < 32; ++r) input[r] = 0xfffffff0 + r;
    input[37] = 0x2032;
    input.set([0x78563412, 0x11223344], 176);
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const translate = (start, end) => core.translate(start, {ranges:[[start, end]], mask});
    const source = translate(pc, pc + split);
    assert.ok(source, name);
    const others = [];
    if (split < words.length * 4) {
      assert.ok(source.relocs.some(r => r.kind === 'call' && r.targetPc === pc + split));
      others.push(translate(pc + split, pc + words.length * 4));
    }
    const before = plain.report().forwarded;
    const control = cppRegion(source, ...others);
    const candidate = plain.lower(source);
    assert.equal(candidate !== source, forwarded > 0, name);
    assert.equal(plain.report().forwarded - before, forwarded, name);
    assert.deepEqual(candidate.entries, source.entries, name);
    const handles = [control, cppRegion(candidate, ...others), cppRegion(marked.lower(source), ...others)];
    for (const {steps, start = 0, budget = 100, eq = false, fp = true, registers,
      status = 0, edge = 0, call = 0} of paths) {
      const state = Object.assign(input.slice(), registers);
      state[32] = eq ? 0x20000000 : 0;
      state[37] = fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(state, pc + start);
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
        assert.deepEqual([...hits], i === 2 ? [BigInt(edge), BigInt(call)] : [0n, 0n], label);
        reached += Number(hits[0]);
        calls += Number(hits[1]);
      }
      ++cases;
    }
  }

  try {
    const {addi, beq, b} = asm;
    const dirty = addi(3, 3, 1);
    const fallthrough = beq(pc + 4, exit + 4);
    const paths = [{steps:4, edge:1}, {steps:2, eq:true}, {steps:2, start:8},
      {steps:2, budget:1}, {steps:2, budget:2}, {steps:4, budget:3, edge:1}];
    compare('dirty alias', [dirty, fallthrough, addi(3, 3, -2), b(pc + 12, exit)], 1, paths);
    compare('register zero', [asm.ori(0, 0, 1), fallthrough, asm.ori(4, 0, 2), b(pc + 12, exit)], 1, paths);
    compare('disjoint', [dirty, fallthrough, addi(4, 5, 1), b(pc + 12, exit)], 0, [{steps:4}]);
    // The target loads r3, r4, r5 and r31. Only the outer two are shared.
    compare('clean and dirty', [addi(31, 3, 5), fallthrough, addi(4, 3, 1), addi(5, 31, -1),
      b(pc + 16, exit)], 2, [{steps:5, edge:1}, {steps:3, start:8}]);

    for (const at of [16, 80]) {
      // The conditional branch and the indirect bctr reach the same body.
      // Only the former can skip its r3 load, in both dispatch layouts.
      const registers = {6:pc + at};
      compare('indirect ' + at, [dirty, beq(pc + 4, pc + at), asm.mtctr(6), asm.bctr(),
        ...Array((at - 16) / 4).fill(0), addi(4, 3, 9), b(pc + at + 4, exit)], 1,
        [{steps:4, eq:true, edge:1}, {steps:6, registers}, {steps:4, start:8, registers},
          {steps:2, start:at}]);
    }

    // Two nested skip labels. Both predecessors of the final block carry
    // r3, but only the first branch (to pc + 16) has the edge counter.
    compare('two labels', [dirty, beq(pc + 4, pc + 16), addi(4, 3, 2), b(pc + 12, exit),
      addi(3, 3, 4), b(pc + 20, pc + 8)], 2, [{steps:6, eq:true, edge:1}, {steps:4},
      {steps:4, eq:true, budget:3, edge:1}, {steps:4, start:16}, {steps:2, start:8}]);

    // The taken arm is emitted first. It wins a tie on one register,
    // but must use the ordinary entry when the other arm supplies both.
    for (const both of [false, true]) {
      compare('diamond ' + both, [beq(pc, pc + 12), addi(4, both ? 3 : 4, -1), b(pc + 8, pc + 20),
        dirty, b(pc + 16, pc + 20), addi(7, 3, 5), addi(6, 4, -1), b(pc + 28, exit)], both ? 2 : 1,
        [{steps:6, eq:true, edge:Number(!both)}, {steps:6, edge:Number(both)}, {steps:3, start:20}]);
    }

    // The second trip must see the backedge's new r3 at the head.
    const loop = {3:0xfffffffe};
    compare('backedge', [addi(3, 3, 2), b(pc + 4, pc + 8), addi(3, 3, -1), asm.cmplwi(3, 0),
      asm.bc(4, 2, pc + 16, pc)], 1, [{steps:10, registers:loop, edge:2},
      {steps:5, budget:4, registers:loop, edge:1}, {steps:7, budget:6, registers:loop, edge:1},
      {steps:3, start:8, registers:{3:1}}]);

    compare('guarded load', [addi(3, 3, 4), fallthrough, asm.lwz(4, 3, -4), b(pc + 12, exit)], 1,
      [{steps:4, registers:{3:scratch}, edge:1}, {steps:4, registers:{3:0x00100000}, edge:1, call:1},
        {steps:2, start:8, registers:{3:scratch + 8}}]);
    // psq_lux f1,r5,r6 uses the interpreter helper, which itself updates
    // r5. The following add must see that update, even on a cold entry.
    const psqLux = (4 << 26) | (1 << 21) | (5 << 16) | (6 << 11) | (38 << 1);
    const registers = {5:scratch, 6:8};
    compare('FP helper', [addi(5, 5, 16), fallthrough, psqLux, addi(7, 5, 1), b(pc + 16, exit)], 1,
      [{steps:5, registers, edge:1, call:1}, {steps:3, registers, start:8, call:1},
        {steps:2, registers, fp:false, status:1}, {steps:0, registers, start:8, fp:false, status:1}]);

    // Both predecessors write r3. The taken path calls another fragment
    // that overwrites r3 before returning to the very same consumer.
    compare('callee clobber', [beq(pc, pc + 12), dirty, b(pc + 8, pc + 20),
      addi(3, 3, 2), asm.bl(pc + 16, pc + 28), addi(4, 3, 3), b(pc + 24, exit),
      addi(3, 3, 4), asm.blr()], 1, [{steps:5, edge:1}, {steps:7, eq:true, call:1},
      {steps:3, eq:true, budget:3}, {steps:5, eq:true, budget:4, call:1}, {steps:2, start:20}], 28);

    const report = plain.report();
    assert.deepEqual(report, marked.report());
    for (const key of ['removedLoads', 'foldedAdds', 'redirected', 'guards']) assert.equal(report[key] ?? 0, 0);
    assert.deepEqual({cases, reached, calls, forwarded:report.forwarded},
      {cases:50, reached:19, calls:5, forwarded:15});
    console.log('Dolphin GPR forwarding comparisons', {fprf, cases, reached, calls, ...report});
  } finally {
    core.module._free(address);
  }
}
