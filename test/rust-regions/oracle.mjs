// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000; // The oracle includes all 256 bytes in its state snapshot.

function inputState() {
  const input = new Uint32Array(248);
  for (let r = 0; r < 32; ++r) input[r] = 0xfffffff0 + r;
  input[3] = input[6] = scratch;
  input[7] = scratch + 8;
  input[37] = 0x2032;
  input[57] = 0x40080000; // f2 = 3.0, f3 = 0.0
  input[176] = 0x78563412;
  input[177] = 0xabcd1234;
  return input;
}

// Compile both versions with Dolphin's real assembler and imports. Every
// execution starts from fresh guest state, including the scratch memory.
export function checkLoweredRegions({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const lowering = new RegionLowering(new WebAssembly.Module(readFileSync(worker)));
  const exit = pc + 128, taken = pc + 132;
  let cases = 0, changedRuns = 0;

  function compile(name, words, changed = true) {
    core.load(pc, bigEndian(words));
    core.loadState(inputState(), pc);
    const original = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(original, name);
    const before = structuredClone(original);
    const control = cppRegion(original);
    const lowered = lowering.lower(original);
    assert.deepEqual(original, before, 'Changed the C++ control for ' + name);
    assert.equal(lowered !== original, changed, name);
    assert.deepEqual(lowered.entries, original.entries);
    assert.equal(lowered.relocs.length, original.relocs.length);
    for (const [i, {offset, ...target}] of lowered.relocs.entries()) {
      const {offset:old, ...expected} = original.relocs[i];
      assert.deepEqual(target, expected, name);
      assert.ok(offset <= old && lowered.code[offset] === original.code[old], name);
    }
    if (changed) assert.ok(lowered.code.length < original.code.length, name);
    const candidate = cppRegion(lowered);
    if (changed) assert.notEqual(candidate, control, 'Reused the control handle for ' + name);

    return function compare(steps, {offset = 0, budget = 100, status = 0, registers = {}, resume = false} = {}) {
      const input = Object.assign(inputState(), registers);
      const reset = () => {
        core.loadState(input, pc + offset);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      const exception = () => {
        assert.equal(core.interpretOne(), 1, name);
        return snapshot();
      };
      const resumed = resume && exception();
      for (const [arm, handle] of [['original', control], ['lowered', candidate]]) {
        reset();
        const label = [name, arm, offset, budget].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        if (resume) assert.deepEqual(exception(), resumed, label);
      }
      ++cases;
      if (changed && steps) ++changedRuns;
      return expected;
    };
  }

  // Each of these bodies executes its sole transformed instruction. An
  // aliased source still needs its incoming value, except for literal zero.
  for (let destination = 0; destination < 32; ++destination) {
    const source = [destination, 0, destination, 3][destination % 4];
    const immediate = [-32768, -1, 0, 32767][destination % 4];
    const previous = lowering.report();
    const run = compile('addi r' + destination, [
      asm.addi(destination, source, immediate), asm.b(pc + 4, exit)
    ]);
    const current = lowering.report();
    assert.equal(current.removedLoads - previous.removedLoads, Number(!source || source !== destination));
    assert.equal(current.foldedAdds - previous.foldedAdds, 1);
    run(2, {budget:1});
  }

  const memory = compile('guarded read and store', [
    asm.addi(7, 3, 4), asm.beq(pc + 4, taken),
    asm.lwz(4, 7, -4), asm.addi(5, 4, 1), asm.stwu(5, 6, 4), asm.b(pc + 20, exit)
  ]);
  assert.equal(memory(6)[177], 0x79563412);
  assert.equal(memory(4, {offset:8})[177], 0xaccd1234);
  // The unmapped low address reads zero through the helper with MMU off.
  assert.equal(memory(6, {registers:{3:0x00100000}})[177], 0x01000000);
  assert.equal(memory(2, {registers:{32:0x20000000}})[47], taken);
  assert.equal(memory(2, {budget:2})[47], pc + 8);

  const loop = compile('backedge', [
    asm.addi(3, 3, 1), asm.cmplwi(3, 0), asm.bc(4, 2, pc + 8, pc),
    asm.addi(9, 3, 5), asm.b(pc + 16, exit)
  ]);
  const registers = {3:0xfffffffe};
  assert.equal(loop(3, {registers, budget:2})[47], pc);
  assert.equal(loop(6, {registers, budget:4})[47], pc + 12);
  assert.equal(loop(8, {registers})[47], exit);
  loop(2, {offset:12});

  const call = compile('guest call and return', [
    asm.addi(7, 3, 4), asm.bl(pc + 4, pc + 16), asm.addi(8, 4, 2), asm.b(pc + 12, exit),
    asm.addi(4, 7, 9), asm.blr()
  ]);
  call(6);
  call(2, {budget:2});
  call(4, {budget:3});
  const external = compile('external call', [
    asm.addi(7, 3, 4), asm.bl(pc + 4, exit), asm.addi(8, 4, 2), asm.b(pc + 12, taken)
  ]);
  external(2);
  external(2, {offset:8});

  const fp = compile('floating-point helper and entry guard', [
    asm.addi(7, 3, 4), asm.beq(pc + 4, taken), 0xfc221824, // fdiv f1, f2, f3
    asm.addi(5, 4, 1), asm.b(pc + 16, exit)
  ]);
  fp(5);
  fp(2, {status:1, registers:{37:0x32}});
  fp(0, {offset:8, status:1, registers:{37:0x32}});

  // The unsupported sc ends the translated prefix. Both versions must
  // expose the same state to the interpreter before it raises the exception.
  compile('resume at sc', [asm.addi(7, 3, 4), 0x44000002])(1, {resume:true});
  compile('unchanged branch', [asm.b(pc, exit)], false)(1);
  const report = lowering.report();
  assert.ok(changedRuns >= 32 && report.outputBytes < report.inputBytes);
  assert.equal(report.refused, 1);
  assert.equal(report.changed + report.refused, report.fragments);
  console.log('Lowered Dolphin region comparisons', {fprf, cases, changedRuns, ...report});
}
