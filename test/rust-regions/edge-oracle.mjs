// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;
const unmapped = 0x0010_0000;
const eq = 0x20000000;

// Only the first direct br_if has a probe. Reaching the predicate does
// not count unless the branch is taken. Track actual helper calls too.
function instrument(fragment, offset, address) {
  const {code, relocs} = fragment;
  assert.equal(code[offset], 0x0d);
  assert.ok(relocs.some(r => r.kind === 'hint' && [4, 5].includes(offset - r.offset) &&
    code[r.offset] === 0x0d && code[r.offset + 1] === 0), 'Missing relocated budget hint');
  const sites = [{offset, address, edge:true}];
  for (const r of relocs) {
    if (r.kind !== 'import') continue;
    assert.equal(code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:address + 8, edge:false});
  }
  return instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
}

function checkSites(source, result) {
  assert.deepEqual(result.entries, source.entries);
  assert.deepEqual(result.heapBases, source.heapBases);
  assert.equal(result.relocs.length, source.relocs.length);
  for (const [i, {offset, ...target}] of result.relocs.entries()) {
    const {offset:old, ...original} = source.relocs[i];
    assert.deepEqual(target, original);
    if (target.kind === 'hint') assert.equal(result.code[offset], source.code[old]);
    else assert.deepEqual(result.code.slice(offset - 1, offset + 5), source.code.slice(old - 1, old + 5));
  }
}

export function checkEdge({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'edge');
  const address = core.module._malloc(16) >>> 0;
  assert.ok(address && address % 8 === 0);
  const marked = new RegionLowering(module, (f, at) => instrument(f, at, address), 'edge');
  const input = new Uint32Array(248);
  input[3] = 0xffffffff;
  input[4] = 0x89abcdef;
  input[5] = scratch;
  input[6] = scratch + 8;
  input[31] = 0x7fffffff;
  input[35] = 3;
  input[37] = 0x2032;
  input.set([0x78563412, 0x0000803f, 0xefcdab89, 0x11223344], 176);
  let cases = 0, reached = 0, calls = 0;

  function compile(name, words, edges = 1) {
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source, name);
    const original = structuredClone(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.deepEqual(plain.report(), marked.report(), name);
    assert.equal(plain.report().edges - before.edges, edges, name);
    assert.equal(candidate !== source, edges > 0, name);
    checkSites(source, candidate);
    const handles = [cppRegion(source), cppRegion(candidate), cppRegion(counted)];
    if (edges) assert.equal(new Set(handles).size, 3, name);

    function run(steps, hits, {start = 0, budget = 100, cr = 0, regs = {}, helpers = 0, status = 0} = {}) {
      const initial = Object.assign(input.slice(), regs);
      initial[32] = cr;
      const reset = () => {
        core.loadState(initial, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let step = 0; step < steps; ++step) {
        const trap = status === 3 && step === steps - 1;
        assert.equal(core.interpretOne(), Number(trap), name);
      }
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const probe = new BigUint64Array(core.module.HEAPU8.buffer, address, 2);
        probe.fill(0n);
        const label = [name, start, budget, cr, status, i].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.deepEqual([...probe], i === 2 ? [BigInt(hits), BigInt(helpers)] : [0n, 0n], label);
        reached += Number(probe[0]);
        calls += Number(probe[1]);
      }
      ++cases;
      return expected;
    }
    return {run, source};
  }

  try {
    const {addi, b, bc, beq, lwz} = asm;
    const exit = pc + 256;
    const inc = addi(3, 3, 1);
    // Only fallthrough can skip the PC writes. Its own conditional
    // selects between two external PCs. The first block costs two cycles.
    const single = compile('fallthrough', [inc, beq(pc + 4, exit),
      addi(31, 3, 4), beq(pc + 12, exit + 4)]);
    for (const budget of [1, 2, 3]) {
      assert.equal(single.run(budget > 2 ? 4 : 2, Number(budget > 2), {budget})[47],
        budget > 2 ? pc + 16 : pc + 8);
      assert.equal(single.run(2, 0, {budget, cr:eq})[47], exit);
    }
    single.run(2, 0, {start:8, cr:eq});
    single.run(2, 0, {start:8});
    single.run(0, 0, {regs:{33:0x80000000}, status:1}); // XER.SO refuses at entry.

    // Both successors have ordinary straight tails to a common join.
    // Enter either cold. Expire at the source or successor with both
    // predicate values. Only the original taken arm owns the probe.
    for (const distance of [16, 128]) {
      const join = pc + distance + 8;
      const {run} = compile('diamond ' + distance, [inc, beq(pc + 4, pc + distance),
        addi(4, 3, -3), b(pc + 12, join), ...Array((distance - 16) / 4).fill(0),
        addi(4, 3, 7), b(pc + distance + 4, join), addi(5, 4, 1), b(join + 4, exit)]);
      for (const cr of [0, eq]) {
        const hit = Number(cr === eq);
        const start = hit ? distance : 8;
        for (const budget of [1, 2]) assert.equal(run(2, 0, {cr, budget})[47], pc + start);
        for (const budget of [3, 4]) assert.equal(run(4, hit, {cr, budget})[47], join);
        assert.equal(run(6, hit, {cr, budget:5})[5], hit ? 8 : 0xfffffffe);
        run(4, 0, {cr, start});
      }
      run(2, 0, {start:distance + 8});
    }

    // Consecutive edits can pass stale PC and NPC through two entries.
    // CR1.EQ uses the opposite polarity. Expiry in the second block
    // must expose its own chosen PC, even after bypassing the first.
    const chain = compile('chain', [inc, beq(pc + 4, exit),
      addi(4, 3, 1), bc(4, 6, pc + 12, exit + 4),
      addi(5, 4, 2), beq(pc + 20, exit + 8)], 2).run;
    const cr1 = 0x02000000;
    assert.equal(chain(6, 1, {cr:cr1})[5], 3);
    assert.equal(chain(4, 1, {budget:4, cr:cr1})[47], pc + 16);
    assert.equal(chain(4, 1, {budget:4})[47], exit + 4);
    chain(4, 1);
    chain(4, 0, {start:8, cr:cr1});
    chain(2, 0, {start:16, cr:eq});

    // bdnz decrements CTR exactly once per decision. The taken arm
    // re-enters the source through the dispatcher until CTR reaches zero.
    const loop = compile('counter loop', [inc, bc(16, 0, pc + 4, pc + 16),
      addi(4, 3, 4), b(pc + 12, pc + 24), addi(3, 3, 5), b(pc + 20, pc),
      addi(5, 4, 1), b(pc + 28, exit)]).run;
    assert.equal(loop(14, 2)[35], 0);
    assert.equal(loop(4, 1, {budget:4, regs:{35:0}})[35], 0xffffffff);
    loop(6, 1, {budget:5});
    loop(6, 1, {budget:6});
    loop(8, 2, {budget:7});
    loop(12, 1, {start:16, regs:{35:2}});

    // The cold direct arm can observe the incoming PC and NPC inside
    // the mfmsr system fallback. A privilege exception halts there.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const system = compile('cold system', [addi(3, 3, 4), beq(pc + 4, pc + 20),
      addi(4, 3, 1), mfmsr, beq(pc + 16, exit),
      lwz(7, 3, -4), beq(pc + 24, exit + 4)]).run;
    assert.equal(system(4, 1, {cr:eq, regs:{3:scratch}})[7], 0x12345678);
    system(4, 1, {cr:eq, regs:{3:unmapped}, helpers:1});
    system(7, 0, {regs:{3:scratch}});
    const user = {37:0x6032, 3:scratch};
    system(4, 0, {regs:user, status:3, helpers:1});
    system(2, 0, {start:8, regs:user, status:3, helpers:1});
    system(2, 0, {regs:user, budget:2});

    // The first arm ends with an external return_call, so only the
    // second direct label is hot. Exercise the inversion and both exits.
    const inverted = compile('cold taken', [inc, beq(pc + 4, pc + 16),
      addi(4, 3, 1), b(pc + 12, pc), addi(4, 3, 2), b(pc + 20, exit)]).run;
    inverted(4, 0, {cr:eq});
    inverted(4, 1, {budget:4});
    inverted(8, 2, {budget:8});
    inverted(2, 0, {budget:2});

    // A source already guarded for FP can directly enter another FP
    // block. Both real memory imports and heap sites surround the edit.
    const lfs = (f, d) => (48 << 26) | (f << 21) | (5 << 16) | d;
    const fp = compile('FP pair', [lfs(1, 0), beq(pc + 4, pc + 16),
      inc, b(pc + 12, exit), lfs(2, 4), beq(pc + 20, exit + 4)]).run;
    const disabled = {37:0x32};
    fp(4, 1, {cr:eq});
    fp(4, 1, {cr:eq, regs:{5:unmapped}, helpers:2});
    fp(4, 0);
    fp(0, 0, {regs:disabled, status:1});
    fp(0, 0, {start:16, regs:disabled, status:1});
    fp(2, 0, {start:8, regs:disabled});

    // An FP-gated alternative disqualifies the entire source, even
    // when the other target qualifies. Equal arms have no distinct edge.
    const gated = compile('FP gate', [inc, beq(pc + 4, pc + 16),
      lfs(1, 0), b(pc + 12, exit), addi(4, 3, 1), beq(pc + 20, exit + 4)], 0).run;
    gated(2, 0, {regs:disabled, status:1});
    gated(4, 0, {regs:disabled, cr:eq});
    gated(4, 0);
    compile('identical arms', [inc, beq(pc + 4, pc + 8),
      addi(4, 3, 1), beq(pc + 12, exit)], 0).run(4, 0);

    // The source budget hint is mandatory. Never assemble malformed
    // metadata. The original and all its relocation records must survive.
    const {source} = single;
    const hint = source.relocs.find(r => r.kind === 'hint' && source.code[r.offset] === 0x0d);
    assert.ok(hint);
    for (const relocs of [source.relocs.filter(r => r !== hint),
      [...source.relocs, {...hint, offset:hint.offset + 1}]]) {
      const invalid = {...source, relocs};
      const before = structuredClone(invalid);
      assert.equal(plain.lower(invalid), invalid);
      assert.equal(marked.lower(invalid), invalid);
      assert.deepEqual(invalid, before);
    }
    assert.deepEqual(plain.report(), marked.report());
    assert.ok(reached && calls);
    console.log('Dolphin edge comparisons', {fprf, cases, reached, calls, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
