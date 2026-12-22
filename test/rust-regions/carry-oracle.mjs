// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {censusPath} from './routes.mjs';

// The census observes the original reloads and flushes. A transfer can
// count a reload even if the same register is clean in one of the blocks.
export function checkCarry({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(censusPath));
  const probe = createCensus(core.module, module, instrumentFragment, 'carry');
  const empty = {activations:0, loads:0, stores:0, plainEdges:0, plainLoads:0, plainStores:0,
    helperEdges:0, helperLoads:0, helperStores:0, opaqueEdges:0, opaqueLoads:0, opaqueStores:0};
  const {addi, beq, b, lwz} = asm;
  const exit = pc + 1024;
  const input = new Uint32Array(248);
  input[3] = 0xfffffffe;
  input[31] = 0x7fffffff;
  input[37] = 0x2032;
  input[176] = 0x78563412;
  let cases = 0, fragments = 0;

  function translate(words) {
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source);
    return source;
  }

  function compile(name, first, second, {back = false, opaque = false} = {}) {
    const other = 4 * (first.length + 1);
    const target = other + 8;
    const last = target + second.length * 4;
    const words = [
      ...first, beq(pc + other - 4, pc + target),
      addi(6, 6, 1), beq(pc + other + 4, pc + last + 4),
      ...second, opaque ? b(pc + last, exit) : beq(pc + last, back ? pc : exit)
    ];
    // The sibling reaches this chain, keeping the actual translated body
    // above 4 KiB without changing any bytes after translation.
    for (let i = 0; i < 48; ++i)
      words.push(addi(9, 9, i + 1), beq(pc + 4 * words.length + 4, exit));
    const source = translate(words);
    assert.ok(source.code.length >= 4096, name);
    assert.equal(source.entries.length, 51, name);
    assert.deepEqual(source.entries.slice(0, 3), [pc, pc + target, pc + other], name);
    const original = structuredClone(source);
    const control = cppRegion(source);
    const counted = probe.instrument(source);
    assert.notEqual(counted, source, name);
    assert.deepEqual(source, original, name);
    assert.deepEqual(counted.entries, source.entries, name);
    const handles = [control, cppRegion(counted)];
    assert.notEqual(handles[0], handles[1], name);
    ++fragments;

    return (steps, counts, {start = 0, eq = true, budget = 100, r3 = input[3]} = {}) => {
      const state = input.slice();
      state[3] = r3;
      state[32] = eq ? 0x20000000 : 0;
      const reset = () => {
        core.loadState(state, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const label = [name, start, steps, eq, budget, i].join(' ');
        const before = probe.snapshot();
        assert.equal(core.runRegion(handle), 0, label);
        assert.deepEqual(snapshot(), expected, label);
        const hits = difference(before, probe.snapshot(), 'carry');
        assert.deepEqual(hits, i ? {...empty, activations:1, ...counts} : empty, label);
      }
      ++cases;
      return expected;
    };
  }

  try {
    assert.deepEqual(probe.snapshot(), empty);
    const first = addi(3, 3, 1), second = addi(3, 3, 2);
    const small = translate([first, beq(pc + 4, exit), second, beq(pc + 12, exit)]);
    assert.ok(small.code.length < 4096);
    assert.equal(probe.instrument(small), small);

    const pair = {loads:2, stores:2, plainEdges:1, plainLoads:1, plainStores:1};
    const plain = compile('same slot', [first], [second]);
    assert.equal(plain(4, pair)[3], 1);
    // The first flush precedes the budget check. Only a live transfer
    // contributes to the edge census. The other arm has no shared slot.
    for (const budget of [1, 2]) {
      const stop = plain(2, {loads:1, stores:1}, {budget});
      assert.equal(stop[3], 0xffffffff);
      assert.equal(stop[47], pc + 16);
    }
    plain(4, pair, {budget:3});
    plain(4, {loads:2, stores:2}, {eq:false, budget:3});
    assert.equal(plain(2, {loads:1, stores:1}, {start:16, r3:7})[3], 9);
    // Enter a different part of the same function. One direct edge in
    // the chain is taken before the next block exhausts the budget.
    plain(4, pair, {start:24, eq:false, budget:4});

    const loop = compile('repeat through head', [first], [second], {back:true});
    loop(8, {loads:4, stores:4, plainEdges:2, plainLoads:2, plainStores:2}, {budget:8});
    loop(6, {...pair, loads:3, stores:3}, {budget:6});

    // These reloads match, but the target leaves r3 clean in the first
    // fixture and the source leaves it clean in the second.
    const read = addi(4, 3, 5);
    const onlyLoad = {loads:3, stores:2, plainEdges:1, plainLoads:1};
    compile('target clean', [first], [read])(4, onlyLoad);
    compile('source clean', [read], [second])(4, onlyLoad);
    // r31 has a two-byte state offset. A contiguous run still counts
    // both registers while the branch itself counts only once.
    const wide = compile('two registers', [first, addi(31, 31, 5)], [second, addi(31, 31, -3)]);
    assert.equal(wide(6, {loads:4, stores:4, plainEdges:1, plainLoads:2, plainStores:2})[31], 0x80000001);

    // The tier describes the successor's code. The same lwz can read
    // direct RAM or execute its imported helper on a low address.
    const memory = compile('helper in successor', [addi(3, 3, 4)], [lwz(3, 3, 0)]);
    const guarded = {loads:2, stores:2, helperEdges:1, helperLoads:1, helperStores:1};
    assert.equal(memory(4, guarded, {r3:0x800ffffc})[3], 0x12345678);
    memory(4, guarded, {r3:0x000ffffc});

    // An external b exits through return_call. Its body still flushes
    // r3, but this is outside the recognized constant-tail store proof.
    compile('opaque successor', [first], [second], {opaque:true})(4,
      {loads:2, stores:2, opaqueEdges:1, opaqueLoads:1});
    const report = probe.report();
    assert.equal(report.inspected, fragments);
    assert.equal(report.sites.activations, fragments);
    console.log('Dolphin carry comparisons', {fprf, cases, counts:probe.snapshot()});
  } finally {
    probe.release();
  }
}
