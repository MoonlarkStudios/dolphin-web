// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

export async function checkFunctionCap({core, pc, state, compare, compile, install, upstream, mask}) {
  const {asm, assemble, wordsToBytes} = await upstream('tests/aot-asm.mjs');
  const {coreRegionTranslator, coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
  const {assembleRegion, claimEntries} = await upstream('src/aot-region-module.js');
  const {regionHash} = await upstream('src/aot-plan.js');
  const caller = pc + 0x40000, entry = caller + 0x1000, exit = entry + 0x1000;
  const blocks = 24;
  const {words, end} = assemble(entry, [
    ...Array.from({length:blocks}, () => [asm.addi(3, 3, 1), asm.cmplwi(3, 0xffff),
      (at, labels) => asm.beq(at, labels.done)]).flat(),
    'done', 0xfc22182a, asm.blr() // fadd, return into the caller's module
  ]);
  const ranges = [[entry, end]];
  const hash = regionHash(address => words[(address - entry) / 4], ranges);
  core.loadState(state(0), entry);
  core.load(entry, wordsToBytes(words));
  const {helperNames, assemble:options} = coreAssembleOptions(core.module);
  const translate = functionCap => coreRegionTranslator(core.module, {mask, helperNames, functionCap})
    .translate([{entry, ranges, hash}]);

  // Stay below the block limit. Only the byte cap should cause a split.
  const [plain] = await translate(0);
  assert.equal(plain.fragment.entries.length, blocks + 1);
  assert.equal(plain.continuations?.length ?? 0, 0);
  const cap = Math.floor(plain.fragment.code.length / 3);
  const [split] = await translate(cap);
  const fragments = claimEntries([split.fragment, ...(split.continuations ?? [])]);
  assert.ok(fragments.length > 1, 'Expected the byte cap to split the callee');
  assert.ok(fragments.every(f => f.code.length <= cap), 'Oversized fragment after split');
  const entries = fragments.flatMap(f => f.entries);
  assert.deepEqual(entries.toSorted(), plain.fragment.entries.toSorted());
  assert.ok(options.chain);
  const {bytes} = assembleRegion(fragments, {...options, fragmentEntries:true});
  install({bytes, entries, members:[{ranges, hash}]});
  install(compile([asm.bl(caller, entry), asm.addi(3, 3, 1), asm.b(caller + 8, exit)], caller, core, true));

  // Every conditional falls through. A single live dispatch must traverse
  // all fragments, execute the floating-point tail and resume the caller.
  const before = core.regionChainStats().chained;
  compare(state(0x900), words.length + 3, () => assert.equal(core.dispatchRegion(), 1), 1000, caller);
  assert.equal(core.pc(), exit);
  assert.equal(core.regionChainStats().chained, before + 1);

  // A changed continuation invalidates the whole callee, including its entry.
  const changed = fragments.at(-1).entry;
  core.load(changed, wordsToBytes([asm.nop()]));
  core.invalidate(changed, 4);
  compare(state(0), 0, () => assert.equal(core.dispatchRegion(), 0), 1000, entry);
}
