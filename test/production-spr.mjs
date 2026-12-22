// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

// Exercise both users of the shared C++ emitter. Translate in supervisor
// mode, then reuse the same region with PR toggled at execution time.
export async function checkSprAccess({asm, pc, exit, core, block, initial, snapshot, bigEndian,
    regionHash, translator, claimEntries, lower, assembleRegion, assemble}) {
  const stats = {blocks:0, regions:0, rewritten:0};
  // mtxer has a separate block boundary covered by region-xer-cases.
  const privileged = [26, 27, 272, 273, 274, 275, 912, 913, 914, 915, 916, 917, 918, 919];
  for (const write of [false, true]) {
    const common = write ? [8, 9] : [1, 8, 9]; // XER, LR and CTR.
    const registers = [...common, ...privileged];
    if (!write) registers.push(1008, 920); // HID0 and HID2 are direct reads only.
    for (const reg of registers) {
      const spr = (gpr, op) => 31<<26 | gpr<<21 | (reg&31)<<16 | (reg>>5)<<11 | op<<1;
      // Commit a dirty register and scratch store before the access.
      // Neither the following store nor its base update may survive a fault.
      const words = [asm.addi(6,6,7), asm.stwu(6,4,4), spr(6,write ? 467 : 339), asm.stwu(6,4,4)];
      // The 248-word state excludes SPRG0..3. Observe the result in r7.
      if (write) words.push(spr(7,339));
      words.push(asm.b(pc+4*words.length,exit));
      const ranges = [[pc, pc+words.length*4]];
      const hash = regionHash(at => words[(at-pc)/4] >>> 0, ranges);
      const plan = {entry:pc, ranges, hash};
      core.loadState(initial(), pc);
      core.load(pc, bigEndian(words));
      const [result] = await translator.translate([plan]);
      assert.ok(result.fragment);
      const claims = claimEntries([result.fragment]);
      const batch = claims.map(lower);
      assert.notDeepEqual(batch[0].code, claims[0].code);
      for (const owners of [claims, batch]) {
        const unit = assembleRegion(owners, {...assemble, fragmentEntries:true});
        core.setRegionsEnabled(true);
        core.setRegionChaining(true);
        try {
          core.queueRegion(unit.bytes, unit.entries.map(([at]) => at), [plan], unit.layout);
          core.serviceRegions();
          for (const user of [false, true]) {
            const label = JSON.stringify({write, reg, user, batch:owners === batch});
            const state = initial({msr:user ? 0x6032 : 0x2032});
            state[6] = 0x12345670;
            state.fill(0x2468, 38, 46);
            const trap = user && !common.includes(reg);
            const steps = trap ? 3 : words.length;
            if (owners === claims) {
              const jit = block.run(words, state);
              assert.equal(jit.code, 0, label+' '+jit.message);
              assert.ok(jit.compiledOps >= 3, label);
              ++stats.blocks;
            }
            for (const budget of [1, 64]) {
              const reset = () => {
                core.loadState(state, pc);
                core.setDowncount(budget);
              };
              reset();
              for (let i = 0; i < steps; ++i)
                assert.equal(core.interpretOne(), Number(trap && i+1 === steps), label);
              const expected = snapshot();
              assert.equal(expected.words[47], trap ? 0x700 : exit, label);
              if (trap) assert.equal(expected.words[240], pc+8, label);
              reset();
              assert.equal(core.dispatchRegion(), 1, label);
              assert.deepEqual(snapshot(), expected, label);
              ++stats.regions;
              if (owners === batch) ++stats.rewritten;
            }
          }
        } finally {
          core.setRegionChaining(false);
          core.setRegionsEnabled(false);
          core.module._DolphinWeb_AotForgetRegionsForTest();
        }
      }
    }
  }
  assert.ok(stats.rewritten > 0);
  return stats;
}
