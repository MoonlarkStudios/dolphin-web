// SPDX-License-Identifier: GPL-2.0-or-later
// Compare original and partially regenerated bodies against Dolphin.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {expressionCompiler} from './expressions.js';
import {readWords} from './direct-oracle.mjs';
import {instrumentFragment} from '../gpr-traffic/emit.js';
import {createCensus, difference} from './census.js';
import {checkComparisons} from './compare-oracle.mjs';
import {checkExpressionPaths} from './expression-path-oracle.mjs';

const examples = new URL('../../compiler/target/wasm32-unknown-unknown/release/examples/', import.meta.url);
const wasm = name => new WebAssembly.Module(readFileSync(new URL(name + '.wasm', examples)));
const census = wasm('region_census'), analysis = wasm('analysis_worker');
const x = (xo, d, a, b) => (31 << 26) | d << 21 | a << 16 | b << 11 | xo << 1;
const d = (op, s, a, value) => (op << 26) | s << 21 | a << 16 | (value & 0xffff);
const rotate = (a, s, sh, mb, me) => (21 << 26) | s << 21 | a << 16 | sh << 11 | mb << 6 | me << 1;

export async function checkExpressions({core, pc, asm, bigEndian, cppRegion, snapshot, fprf,
  translate, identity, regionHash, claimEntries, base}) {
  let calls = 0, candidates = 0, multi = 0;
  const capture = expressionCompiler(census, analysis, {
    translate, identity, readWords:(at, n) => readWords(core, at, n), regionHash,
    batch:true, verify:true,
    onBatch(row) {
      ++calls;
      candidates += row.candidates;
      if (row.emitted > 1) ++multi;
    }
  });
  let programs = 0, edits = 0, cases = 0, bytesIn = 0, bytesOut = 0;
  const final = pc + 1024;
  const state = new Uint32Array(248);
  state[37] = 0x2032;
  for (let i = 0; i < 32; ++i) state[i] = Math.imul(i + 1, 0x9e3779b9);
  state[3] = 0xffff_ffff;

  async function prepare(words, starts, probe) {
    const job = await capture(words);
    assert.ok(job);
    const [owner] = claimEntries([job.fragment]);
    const copy = structuredClone(job.fragment);
    const result = job.compile(owner);
    assert.deepEqual(job.fragment, copy);
    if (!starts.length) {
      assert.equal(result, null);
      return;
    }
    assert.ok(result, 'Refused expression program ' + programs);
    assert.deepEqual(result.edits.map(edit => edit.pc), starts);
    assert.notDeepEqual(result.fragment.code, job.fragment.code);
    assert.deepEqual(result.fragment.entries, job.fragment.entries);
    if (!programs) {
      assert.equal(job.compile({...owner, code:owner.code.slice()}), null);
      assert.equal(job.compile({...owner, entries:owner.entries.slice(0, 1)}), null);
      // Keep the edited block identical while changing the opaque tail.
      // A new translation cannot borrow the original fragment's owner.
      const other = await capture(words.with(-2, words.at(-2) ^ 1));
      const [second] = claimEntries([other.fragment]);
      assert.equal(other.compile(owner), null);
      assert.equal(job.compile(second), null);
      assert.equal(job.compile(owner), null);
      core.load(pc, bigEndian(words));
      try {
        owner.code[owner.code.length - 1] ^= 1;
        assert.equal(job.compile(owner), null);
      } finally {
        owner.code[owner.code.length - 1] ^= 1;
      }
      try {
        core.load(pc, bigEndian([words[0] ^ 1]));
        assert.equal(job.compile(owner), null);
      } finally {
        core.load(pc, bigEndian([words[0]]));
      }
      assert.deepEqual(job.compile(owner), result);
    }
    ++programs;
    edits += starts.length;
    for (const e of result.edits) {
      bytesIn += e.end - e.start;
      bytesOut += e.bytes.length;
    }
    const handles = [cppRegion(job.fragment), cppRegion(result.fragment)];
    if (probe) handles.push(cppRegion(probe.instrumentSelection(job.fragment, 'refused', result)));
    return handles;
  }

  function run(handles, entry, steps, budget, cr, expectedPc, so = false, status = steps ? 0 : 1) {
    state[32] = cr;
    state[33] = so ? 0x80000000 : 0;
    const reset = () => {
      core.loadState(state, entry);
      core.setDowncount(budget);
    };
    reset();
    for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
    const expected = snapshot();
    assert.equal(core.pc(), expectedPc);
    assert.equal(core.downcount(), (budget - steps) | 0);
    let internal;
    for (const [i, handle] of handles.entries()) {
      reset();
      const label = [programs, cases, i, budget, steps].join(' ');
      assert.equal(core.runRegion(handle), status, label);
      assert.deepEqual(snapshot(), expected, label);
      // The interpreter exposes packed flags. The compiled variants must
      // also agree on the exact lazy values seen by a later compiled block.
      const crFields = new Uint32Array(core.module.HEAPU8.buffer, base + 672, 16);
      if (i === 0) internal = crFields.slice();
      else assert.deepEqual(crFields, internal, label);
    }
    ++cases;
  }

  // A condition on every CR bit. Rotate the input register and both
  // destinations across low and high offsets, including real register zero.
  for (const bo of [4, 12]) for (let bit = 0; bit < 32; ++bit) {
    const r = (bit + 1) % 32, flag = 0x80000000 >>> bit;
    const taken = pc - 32;
    const ops = [asm.addi(bit, r, bit % 2 ? -32768 : 32767),
      asm.ori(r, bit, 0x8001), asm.addi(bit, r, 1)];
    const fall = pc + 16;
    const handles = await prepare([...ops, asm.bc(bo, bit, pc + 12, taken),
      asm.addi(27, bit, 23), asm.b(fall + 4, final)], [pc]);
    for (const budget of [1, 4, 5, 7]) {
      run(handles, pc, 4, budget, bo === 12 ? flag : 0, taken);
      run(handles, pc, budget > 4 ? 6 : 4, budget, bo === 4 ? flag : 0, budget > 4 ? final : fall);
    }
    run(handles, fall, 2, 1, flag, final);
    run(handles, pc, 0, 7, flag, pc, true);
    run(handles, pc + 4, 0, 7, flag, pc + 4);
  }

  // A reaches C before B in discovery order. B jumps internally to C.
  // The FP block and its guarded entry stay under C++ control.
  const prefix = [
    asm.lis(0, 0x7fff), d(15, 2, 0, -1), d(15, 31, 3, 0x8000),
    d(25, 0, 1, 0x1234), d(26, 1, 31, 0x8001), d(27, 1, 0, 0x7654),
    x(444, 2, 3, 31), x(316, 3, 4, 1), x(266, 4, 4, 2), x(40, 5, 3, 4),
    rotate(6, 5, 7, 27, 8), rotate(7, 5, 0, 0, 31)
  ];
  const a = prefix.length + 1, b = pc + 4 * a, c = b + 8;
  const mixed = await prepare([...prefix, asm.beq(b - 4, c), asm.addi(6, 7, 12), asm.b(b + 4, c),
    0xfc22182a, asm.b(c + 4, final)], [pc, b]);
  run(mixed, pc, a, 1, 0, b);
  run(mixed, pc, a, a, 0x20000000, c);
  run(mixed, pc, a + 2, a + 1, 0, c);
  run(mixed, pc, a + 4, a + 5, 0, final);
  run(mixed, pc, a + 2, a + 5, 0x20000000, final);
  run(mixed, b, 2, 1, 0, c);
  run(mixed, b, 4, 5, 0, final);
  run(mixed, c, 2, 3, 0, final);

  // Boundary and refusal fixtures. An earlier CR write stays in C++.
  for (const n of [63, 64]) {
    const ops = Array.from({length:n}, (_, i) => asm.addi(3, 3, i + 1));
    const end = pc + 4 * (n + 1);
    const handles = await prepare([...ops, asm.beq(end - 4, pc - 32),
      asm.addi(4, 3, 0), asm.b(end + 4, final)], n === 63 ? [pc] : []);
    if (handles) {
      run(handles, pc, n + 1, n + 1, 0, end);
      run(handles, pc, n + 3, n + 4, 0, final);
    }
  }
  await prepare([asm.cmplwi(3, 1), asm.addi(3, 3, 1), asm.beq(pc + 8, pc - 32),
    asm.b(pc + 12, final)], []);
  const integer = {programs, edits, cases, bytesIn, bytesOut};
  const counterCases = await checkComparisons({pc, asm, state, final, prepare, run, translate, cppRegion, core, census});
  console.log('Dolphin comparison and branch tests', {fprf, programs:programs - integer.programs,
    edits:edits - integer.edits, cases:cases - integer.cases - counterCases, counterCases,
    bytesIn:bytesIn - integer.bytesIn, bytesOut:bytesOut - integer.bytesOut});
  // Check the independent entry counters against the interpreter. The
  // backedge revisits the same conditional three times on a short budget.
  const expressionCases = cases;
  const probe = createCensus(core.module, census, instrumentFragment, 'expressions');
  const empty = {activations:0, fp:0, opaque:0, otherStatic:0, jump:0, conditional:0,
    longJump:0, longConditional:0};
  try {
    const start = pc + 20, short = start + 8, fp = short + 8;
    const {fragment} = await translate([
      ...Array.from({length:4}, () => asm.addi(3, 3, 1)), asm.beq(pc + 16, short),
      asm.addi(3, 3, 2), asm.b(start + 4, short),
      // A dependent increment keeps the backedge out of Dolphin's idle loop path.
      asm.addi(4, 4, 1), asm.beq(short + 4, short),
      0xfc22182a, asm.b(fp + 4, final)
    ]);
    assert.deepEqual(fragment.entries, [pc, short, start, fp]);
    const marked = probe.instrument(fragment);
    assert.notEqual(marked, fragment);
    const control = cppRegion(fragment), counted = cppRegion(marked);
    function count(entry, steps, budget, cr, end, expected) {
      const before = probe.snapshot();
      run([control, counted], entry, steps, budget, cr, end);
      assert.deepEqual(difference(before, probe.snapshot(), 'expressions'),
        {...empty, activations:1, ...expected});
    }
    count(pc, 11, 12, 0, final, {longConditional:1, jump:1, conditional:1, fp:1});
    count(pc, 5, 1, 0x20000000, short, {longConditional:1});
    count(short, 6, 5, 0x20000000, short, {conditional:3});
    count(start, 2, 2, 0, short, {jump:1});
    count(fp, 2, 3, 0, final, {fp:1});
    assert.equal(probe.report().inserted, 5);
  } finally {
    probe.release();
  }
  console.log('Dolphin integer expression comparisons', {fprf, ...integer, counterCases:cases - expressionCases});
  assert.ok(calls > 0 && multi > 0 && candidates > calls);
  console.log('Dolphin differential batch checks', {fprf, calls, candidates, multi});

  // The analyzer jumps over an unreachable instruction and never visits
  // the last word. Both stay in the range hash. Only recorded instructions
  // may contribute to the body, including at a cold successor entry.
  const captureSource = expressionCompiler(census, analysis, {
    translate, identity, readWords:(at, n) => readWords(core, at, n), regionHash,
    source:true, batch:true, verify:true
  });
  const paths = createCensus(core.module, census, instrumentFragment, 'sourceSelection');
  const initial = cases;
  try {
    for (const [name, r, src] of [['independent', 7, 7], ['reuse', 7, 3],
      ['overwrite', 3, 7], ['update', 3, 3]]) {
      const next = pc + 12, opaque = next + 8;
      const words = [asm.addi(3, 3, 1), asm.b(pc + 4, next), asm.addi(4, 4, 1),
        asm.addi(r, src, 5), asm.b(next + 4, opaque), 0xfc22182a,
        asm.b(opaque + 4, final), asm.addi(5, 5, 1)];
      assert.equal(await capture(words), null);
      const job = await captureSource(words);
      assert.ok(job);
      const [owner] = claimEntries([job.fragment]);
      const result = job.compile(owner);
      assert.deepEqual(result?.edits.map(e => e.pc), [pc, next]);
      for (const index of [0, 2, 7]) {
        core.load(pc + 4 * index, bigEndian([words[index] ^ 1]));
        assert.equal(job.compile(owner), null);
        core.load(pc + 4 * index, bigEndian([words[index]]));
      }
      const marked = paths.instrumentSelection(owner, 'refused', result);
      const handles = [cppRegion(owner), cppRegion(result.fragment), cppRegion(marked)];
      const before = paths.snapshot();
      run(handles, pc, 2, 1, 0, next);
      run(handles, pc, 2, 2, 0, next);
      run(handles, pc, 4, 3, 0, opaque);
      run(handles, pc, 6, 7, 0, final);
      run(handles, next, 2, 2, 0, opaque);
      const empty = Object.fromEntries(Object.keys(before).map(k => [k, 0]));
      assert.deepEqual(difference(before, paths.snapshot(), 'sourceSelection'),
        {...empty, activations:5, emitted:7, other:1, [name]:2});
    }
    // The taken edge skips one assignment. The two original blocks
    // share their last two guest instructions, with distinct budgets,
    // entry points, analyzer facts and non-overlapping Wasm intervals.
    const fall = pc + 8, suffix = pc + 12, opaque = pc + 20;
    const words = [asm.addi(3, 3, 1), asm.beq(pc + 4, suffix),
      asm.addi(3, 3, 2), asm.addi(3, 3, 3), asm.b(pc + 16, opaque),
      0xfc22182a, asm.b(opaque + 4, final)];
    assert.equal(await capture(words), null);
    const job = await captureSource(words);
    assert.ok(job);
    const [owner] = claimEntries([job.fragment]);
    const result = job.compile(owner);
    assert.deepEqual(result?.edits.map(e => e.pc), [pc, suffix, fall]);
    core.load(suffix, bigEndian([words[3] ^ 1]));
    assert.equal(job.compile(owner), null);
    core.load(suffix, bigEndian([words[3]]));
    const marked = paths.instrumentSelection(owner, 'refused', result);
    const handles = [cppRegion(owner), cppRegion(result.fragment), cppRegion(marked)];
    const before = paths.snapshot();
    for (const [cr, next, length] of [[0, fall, 3], [0x20000000, suffix, 2]]) {
      run(handles, pc, 2, 2, cr, next);
      run(handles, pc, 2 + length, 3, cr, opaque);
      run(handles, pc, 4 + length, 6 + length, cr, final);
      run(handles, next, length, 1, cr, opaque);
    }
    const counts = difference(before, paths.snapshot(), 'sourceSelection');
    assert.equal(counts.emitted, 12);
    assert.equal(counts.update, 4);
    assert.equal(counts.other, 2);
  } finally {
    paths.release();
  }
  console.log('Dolphin source and direct path comparisons', {fprf, cases:cases - initial});
  const beforePaths = cases;
  const pathsChecked = await checkExpressionPaths({core, pc, asm, identity, regionHash, translate,
    claimEntries, cppRegion, state, run, final, census, analysis});
  console.log('Dolphin paired expression comparisons', {fprf, cases:cases - beforePaths, ...pathsChecked});
  if (process.argv.includes('--profile-expressions')) {
    const {profileExpressions} = await import('./expression-profile.mjs');
    await profileExpressions({core, pc, asm, identity, regionHash, translate, claimEntries,
      census, analysis, fprf});
  }
}
