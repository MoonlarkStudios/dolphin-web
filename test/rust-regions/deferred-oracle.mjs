// SPDX-License-Identifier: GPL-2.0-or-later
// Check CR publication on the observing arm and at the exact block budget.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const compare = (field, signed, register, immediate) => {
  const source = (field << 23) | (3 << 16);
  if (register) return (31 << 26) | source | (31 << 11) | (signed ? 0 : 32 << 1);
  return ((signed ? 11 : 10) << 26) | source | (immediate & 0xffff);
};

export async function checkDeferred({core, pc, asm, base, translate, claimEntries, cppRegion,
    snapshot, fprf, worker}) {
  const {addi, b, bc, beq, cmplwi, lwz} = asm;
  const exit = pc + 256;
  const address = core.module._malloc(8) >>> 0;
  assert.ok(address && address % 8 === 0);
  const plain = new RegionLowering(worker, undefined, 'deferred');
  const marked = new RegionLowering(worker, (fragment, offset) => {
    assert.equal(fragment.code[offset], 0x0d);
    return instrumentSites({...fragment, sites:[{offset, address, edge:true}]});
  }, 'deferred');
  let cases = 0, hits = 0;

  async function prepare(name, words, edits = 1) {
    const job = await translate(words.map(n => n >>> 0));
    assert.ok(job.fragment && job.packet, name);
    const [source] = claimEntries([job.fragment]);
    const original = structuredClone(source);
    const before = plain.report().deferred;
    const result = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.equal(plain.report().deferred - before, edits, name);
    assert.deepEqual(plain.report(), marked.report());
    assert.equal(result !== source, edits > 0, name);
    assert.deepEqual(result.entries, source.entries);
    assert.deepEqual(result.heapBases, source.heapBases);
    assert.equal(result.relocs.length, source.relocs.length);
    for (const [i, {offset, ...target}] of result.relocs.entries()) {
      const {offset:old, ...prior} = source.relocs[i];
      assert.deepEqual(target, prior);
      const width = target.kind === 'hint' ? 1 : 5;
      assert.deepEqual(result.code.slice(offset, offset + width), source.code.slice(old, old + width));
    }
    const handles = [source, result, counted].map(f => cppRegion(f));
    return (steps, hit, {start = 0, budget = 100, cr = 0, regs = {}, so = false} = {}) => {
      const state = new Uint32Array(248);
      state[32] = cr;
      state[33] = so ? 0x80000000 : 0;
      state[37] = 0x2032;
      Object.assign(state, regs);
      const reset = () => {
        core.loadState(state, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      let fields;
      for (const [index, handle] of handles.entries()) {
        reset();
        const counter = new BigUint64Array(core.module.HEAPU8.buffer, address, 1);
        counter[0] = 0n;
        const label = [name, index, cases, start, budget].join(' ');
        assert.equal(core.runRegion(handle), Number(so), label);
        assert.deepEqual(snapshot(), expected, label);
        // The packed CR alone cannot distinguish different lazy differences.
        const raw = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
        if (!index) fields = raw.slice();
        else assert.deepEqual(raw, fields, label);
        assert.equal(counter[0], index === 2 ? BigInt(hit) : 0n, label);
      }
      ++cases;
      hits += hit;
      return expected;
    };
  }

  try {
    for (const signed of [true, false]) for (const register of [true, false]) {
      for (const bit of [0, 1, 2]) for (const bo of [4, 12]) {
        const field = (bit + 3 * Number(signed) + 2 * Number(register) + Number(bo === 4)) % 8;
        const immediate = signed ? -32768 : 65535;
        const name = [signed, register, field, bit, bo].join(' ');
        const run = await prepare(name, [compare(field, signed, register, immediate),
          bc(bo, 4 * field + bit, pc + 4, exit), cmplwi(5, 13, field), b(pc + 12, exit + 4)]);
        for (const [left, right] of [[0, 0], [0x80000000, 0x7fffffff], [0x7fffffff, 0x80000000],
          [0xffffffff, 1], [immediate, immediate]]) {
          const x = signed ? left | 0 : left >>> 0;
          const y = register ? (signed ? right | 0 : right >>> 0) : immediate;
          const flag = [x < y, x > y, x === y][bit];
          const taken = flag === (bo === 12);
          const args = {regs:{3:left, 31:right}, cr:flag ? 0 : 0xffffffff};
          // Expiry must expose the first comparison even when its chosen
          // destination would immediately overwrite that same field.
          for (const budget of [1, 2])
            assert.equal(run(2, 0, {...args, budget})[47], taken ? exit : pc + 8);
          assert.equal(run(taken ? 2 : 4, Number(!taken), {...args, budget:3})[47],
            taken ? exit : exit + 4);
        }
        run(2, 0, {start:8, cr:0xffffffff});
        run(0, 0, {so:true});
      }
    }

    // Only the taken arm overwrites CR0. The source comparison uses an
    // updated register, and both destinations must see its dirty value.
    const taken = await prepare('taken', [addi(3, 3, 1), cmplwi(3, 0), beq(pc + 8, pc + 20),
      addi(5, 3, 1), b(pc + 16, exit), cmplwi(3, 1), b(pc + 24, exit + 4)]);
    taken(3, 0, {regs:{3:0xffffffff}, budget:3});
    taken(5, 1, {regs:{3:0xffffffff}, budget:4});
    taken(5, 0, {regs:{3:0}});
    taken(2, 0, {start:12});
    taken(2, 0, {start:20});

    // The first comparison remains observable on these prefixes.
    const head = [cmplwi(3, 1), beq(pc + 4, exit)];
    const different = await prepare('different field', [...head, cmplwi(5, 0, 1), b(pc + 12, exit)], 0);
    different(4, 0);
    const memory = await prepare('memory before overwrite', [...head, lwz(4, 3, 0),
      cmplwi(4, 0), b(pc + 16, exit)], 0);
    memory(5, 0, {regs:{3:0x80100000}});
    const stored = await prepare('stored bit', [cmplwi(3, 1), beq(pc + 4, exit, 1),
      cmplwi(4, 0), b(pc + 12, exit)], 0);
    stored(4, 0);
    stored(2, 0, {cr:0x02000000});
    assert.ok(hits > 0);
    console.log('Deferred CR comparisons', {fprf, cases, hits, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
