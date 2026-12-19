// SPDX-License-Identifier: GPL-2.0-or-later
import {splitSelection} from './region-split/selection.mjs';
import assert from 'node:assert/strict';

export async function checkSplitCases({core, pc, state, compare, install, upstream, translate, pack}) {
  const {asm, assemble, wordsToBytes} = await upstream('tests/aot-asm.mjs');
  const {regionHash} = await upstream('src/aot-plan.js');
  const {regionModuleEntries, REGION_ENTRY_FRAGMENTS_SECTION} = await upstream('src/aot-region-module.js');
  const entry = pc + 0x50000, exit = entry + 0x1000;
  const mtlr6 = 0x7cc803a6, fadd = 0xfc22182a;
  const {words, labels, end} = assemble(entry, [
    'outer', (at, l) => asm.bl(at, l.middle),
    'resume', asm.addi(3, 3, 5), at => asm.b(at, exit),
    'middle', asm.mflr(6), (at, l) => asm.bl(at, l.leaf),
    'returning', asm.addi(3, 3, 7), mtlr6, asm.blr(),
    'fp', fadd, asm.blr(),
    'leaf', asm.cmplwi(3, 0), (at, l) => asm.beq(at, l.fp),
    'fallthrough', asm.addi(3, 3, 1), (at, l) => asm.b(at, l.fp)
  ]);
  const ranges = [[entry, end]];
  const hash = regionHash(address => words[(address - entry) / 4], ranges);
  const saved = core.state(), before = core.pc(), budget = core.downcount();
  const count = core.regionCount();
  const original = core.ram().slice(entry & 0x01ffffff, end & 0x01ffffff);
  try {
    core.loadState(state(0), entry);
    const plain = await translate(entry, words, 0);
    const starts = Object.values(labels);
    assert.deepEqual(plain.entries.toSorted(), starts);
    for (const target of [1, Math.ceil(plain.code.length / 2)]) {
      const split = await translate(entry, words, target);
      const {pieces, ...logical} = split;
      assert.deepEqual(logical, plain);
      assert.ok(pieces.length > 1);
      if (target === 1) assert.equal(pieces.length, starts.length);
      else assert.ok(pieces.length < starts.length, 'Expected multi-block pieces');
      assert.deepEqual(split.pieces.flatMap(f => f.entries).toSorted(), starts);

      // Check the installed shape too. A fallback to the uncut function
      // would otherwise match the interpreter without crossing any boundary.
      const bytes = pack([split]);
      const module = new WebAssembly.Module(bytes);
      assert.deepEqual(regionModuleEntries(module), starts);
      const [owners] = WebAssembly.Module.customSections(module, REGION_ENTRY_FRAGMENTS_SECTION);
      assert.deepEqual([...new Uint32Array(owners)],
        starts.map(at => pieces.findIndex(piece => piece.entries.includes(at))));
      install({bytes, entries:split.entries, members:[{ranges, hash}]});
      assert.equal(core.regionCount(), count + starts.length);

      // Each entry must also work as the first block of a short CPU slice.
      for (const [i, at] of starts.entries()) {
        const steps = ((starts[i + 1] ?? end) - at) / 4;
        compare(state(0), steps, () => assert.equal(core.dispatchRegion(), 1), 1, at);
      }

      // Each path must resume both callers within one live dispatch.
      for (const input of [0, 1]) {
        const initial = state(0x900);
        initial[3] = input;
        const steps = words.length - (input ? 0 : 2);
        compare(initial, steps, () => assert.equal(core.dispatchRegion(), 1), 1000, entry);
        assert.equal(core.pc(), exit);
      }
      // Both callers must propagate a budget exit or an unavailable FPU.
      compare(state(0), 3, () => assert.equal(core.dispatchRegion(), 1), 3, entry);
      assert.equal(core.pc(), labels.leaf);
      const lazy = state(0);
      lazy[37] &= ~0x2000;
      compare(lazy, 5, () => assert.equal(core.dispatchRegion(), 0), 1000, entry);
      assert.equal(core.pc(), labels.fp);

      core.load(labels.fp, wordsToBytes([asm.nop()]));
      core.invalidate(labels.fp, 4);
      compare(state(0), 0, () => assert.equal(core.dispatchRegion(), 0), 1000, entry);
      assert.equal(core.regionCount(), count);
    }

    // Form the same module from two logical fragments. Keep one intact
    // while splitting the other, then reverse their roles. The first
    // fragment calls the second and must resume on both branch paths.
    const through = (labels.middle - entry) / 4;
    for (const selected of [0, 1]) {
      const caller = await translate(entry, words.slice(0, through), 1);
      const callee = await translate(labels.middle, words.slice(through), 1);
      const claimed = [caller, callee];
      assert.ok(claimed.every(f => f.pieces.length > 1));
      const study = splitSelection({mode:'sampled', plan:{owners:[selected]}});
      const bytes = pack(claimed, study);
      const module = new WebAssembly.Module(bytes);
      assert.deepEqual(regionModuleEntries(module), starts);
      const [section] = WebAssembly.Module.customSections(module, REGION_ENTRY_FRAGMENTS_SECTION);
      const expected = claimed.flatMap((f, index) => index === selected ? f.pieces : [f]);
      assert.deepEqual([...new Uint32Array(section)],
        starts.map(at => expected.findIndex(f => f.entries.includes(at))));
      install({bytes, entries:starts, members:[{ranges, hash}]});
      assert.equal(core.regionCount(), count + starts.length);
      for (const input of [0, 1]) {
        const initial = state(0x900);
        initial[3] = input;
        compare(initial, words.length - (input ? 0 : 2), () => assert.equal(core.dispatchRegion(), 1), 1000, entry);
        assert.equal(core.pc(), exit);
      }
      compare(state(0), 1, () => assert.equal(core.dispatchRegion(), 1), 1, entry);
      assert.equal(core.pc(), labels.middle);
      core.load(labels.fp, wordsToBytes([asm.nop()]));
      core.invalidate(labels.fp, 4);
      compare(state(0), 0, () => assert.equal(core.dispatchRegion(), 0), 1000, entry);
      assert.equal(core.regionCount(), count);
    }
  } finally {
    core.load(entry, original);
    core.invalidate(entry, end - entry);
    core.loadState(saved, before);
    core.setDowncount(budget);
  }
}
