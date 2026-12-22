// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);

function checkSites(source, candidate) {
  assert.deepEqual(candidate.entries, source.entries);
  assert.deepEqual(candidate.heapBases, source.heapBases);
  assert.equal(candidate.relocs.length, source.relocs.length);
  let dispatch;
  for (const [i, {offset, ...target}] of candidate.relocs.entries()) {
    const {offset:old, ...original} = source.relocs[i];
    assert.deepEqual(target, original);
    if (target.kind === 'hint') assert.equal(candidate.code[offset], source.code[old]);
    else assert.deepEqual(candidate.code.slice(offset - 1, offset + 5), source.code.slice(old - 1, old + 5));
    if (target.kind === 'dispatch') dispatch = offset - old;
  }
  // Every insertion precedes the dispatch relocation in the exit.
  assert.equal(dispatch, candidate.code.length - source.code.length);
  if (candidate !== source) assert.ok(dispatch > 0);
}

// The probe measures only a taken shortcut to $D. A hole still reaches
// $D through the sparse head, and an exhausted budget exits through $X.
export function checkEscape({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'escape');
  const address = core.module._malloc(8) >>> 0;
  assert.ok(address && address % 8 === 0);
  let probes = 0, cases = 0, reached = 0;
  const marked = new RegionLowering(module, (fragment, offset) => {
    const code = fragment.code;
    assert.equal(code[offset], 0x0d);
    assert.equal(code[offset + 2], 0x0c);
    assert.equal(code[offset + 1] + 1, code[offset + 3]); // $D immediately inside $L
    ++probes;
    return instrumentSites({...fragment, sites:[{offset, address, edge:true}]});
  }, 'escape');
  const {addi, b, beq, bl, blr, bctr, bctrl, mtctr} = asm;
  const exit = pc + 1024;
  const inc = addi(3, 3, 1);
  const ctr = [mtctr(6), bctr()];
  const input = new Uint32Array(248);
  input[3] = 5;
  input[5] = 0x80100000;
  input[37] = 0x2032;
  input[176] = 0x803f;

  function translate(at, words) {
    core.load(at, bigEndian(words));
    core.loadState(input, at);
    const source = core.translate(at, {ranges:[[at, at + 4 * words.length]], mask});
    assert.ok(source);
    return source;
  }

  // Four short conditional blocks, the indirect tail and a distant
  // destination give six labels. A conditional or linked tail adds a
  // fallthrough label. The translator emits the distant target second.
  function compile(name, tail, {prefix = 4, far = 512, next = false, second = false, op,
    escapes = 1, base = pc, callers = [], hideFar = false} = {}) {
    const words = [];
    for (let i = 0; i < prefix; ++i)
      words.push(i === 1 && op ? op : addi(3, 3, i + 1), beq(base + 8 * i + 4, base + far));
    words.push(...tail);
    if (next) words.push(addi(4, 4, 7), b(base + 8 * prefix + 12, exit));
    while (words.length < far / 4) words.push(0);
    words.push(addi(4, 3, 15), second ? blr() : b(base + far + 4, exit));
    const source = translate(base, words);
    assert.equal(source.entries.length, prefix + 2 + Number(next), name);
    assert.equal(source.entries[1], base + far, name);
    if (hideFar) source.entries = source.entries.filter(at => at !== base + far);
    const original = structuredClone(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.equal(candidate !== source, escapes > 0, name);
    assert.equal(counted !== source, escapes > 0, name);
    assert.equal(plain.report().escapes - before.escapes, escapes, name);
    assert.equal(probes, plain.report().changed, name);
    assert.deepEqual(plain.report(), marked.report(), name);
    checkSites(source, candidate);
    const handles = [source, candidate, counted].map(fragment => cppRegion(...callers, fragment));
    if (escapes) assert.equal(new Set(handles).size, 3, name);

    return (steps, hits, {start = 0, target = exit, lr = target, eq = false,
      budget = 100, fp = true, trap = false, status = 0} = {}) => {
      const initial = input.slice();
      initial[6] = target;
      initial[32] = eq ? 0x20000000 : 0;
      initial[34] = lr;
      initial[37] = trap ? 0x6032 : fp ? 0x2032 : 0x32;
      const reset = () => {
        core.loadState(initial, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let step = 0; step < steps; ++step)
        assert.equal(core.interpretOne(), Number(trap && step === steps - 1), name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const counter = new BigUint64Array(core.module.HEAPU8.buffer, address, 1);
        counter[0] = 0n;
        const label = [name, start, steps, budget, eq, fp, i].join(' ');
        assert.equal(core.runRegion(handle), trap ? 3 : status, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        assert.equal(counter[0], i === 2 ? BigInt(hits) : 0n, label);
        reached += Number(counter[0]);
      }
      ++cases;
      return expected;
    };
  }

  try {
    // Span 25 is the first sparse shape with six labels. Exercise both
    // endpoints, holes, ignored low bits, and a target below the range.
    const jump = compile('bctr', ctr, {far:96});
    for (let i = 0; i <= 4; ++i) jump(10 - 2 * i, 1, {start:8 * i});
    jump(2, 0, {start:96});
    jump(6, 0, {start:32, target:pc, eq:true});
    jump(4, 0, {start:32, target:pc + 99});
    for (const offset of [4, 36, 92]) jump(2, 0, {start:32, target:pc + offset});
    for (const target of [pc - 4, pc + 100, 0xfffffffc]) jump(2, 1, {start:32, target});
    for (const budget of [2, 3, 4]) jump(2, Number(budget > 3), {start:32, budget});
    jump(6, 0, {start:32, target:pc + 32, budget:9});
    const hidden = compile('private high label', ctr, {hideFar:true});
    hidden(4, 0, {start:32, target:pc + 512});
    hidden(2, 1, {start:32, target:pc + 516});

    const link = compile('bctrl', [mtctr(6), bctrl()], {next:true});
    assert.equal(link(2, 1, {start:32})[34], pc + 40);
    link(4, 0, {start:32, target:pc + 40});
    link(4, 0, {start:32, target:pc + 512});
    for (const [name, tail] of [['beqlr', [inc, 0x4d820020]], ['beqctr', [mtctr(6), 0x4d820420]]]) {
      const conditional = compile(name, tail, {next:true});
      assert.equal(conditional(4, 0, {start:32})[4], 7);
      conditional(2, 1, {start:32, eq:true});
      conditional(4, 0, {start:32, eq:true, target:pc + 512});
      conditional(2, 0, {start:32, eq:true, target:pc + 4});
    }

    // Only the first inserted br_if (in the distant blr block) owns a
    // counter. Exiting through the second bctr must leave it untouched.
    const pair = compile('two exits', ctr, {second:true, escapes:2});
    pair(2, 1, {start:512});
    pair(2, 0, {start:32});
    pair(4, 1, {start:32, target:pc + 512, lr:exit});
    pair(4, 0, {start:512, lr:pc + 32});

    // Re-enter the guarded label with FP enabled and disabled. An
    // out-of-range destination cannot select an FP-gated entry.
    const lfs = (48 << 26) | (1 << 21) | (5 << 16);
    const fp = compile('FP lookup', ctr, {op:lfs});
    fp(10, 1);
    fp(6, 0, {start:32, target:pc + 8, eq:true});
    fp(2, 0, {start:32, target:pc + 8, fp:false, status:1});
    fp(2, 1, {start:32, fp:false});
    fp(0, 0, {start:8, fp:false, status:1});
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const system = compile('privilege trap', [inc, blr()], {op:mfmsr});
    system(10, 1);
    system(3, 0, {trap:true});

    // An out-of-range blr under two guest calls must still carry the
    // return flag through $D. Both callers resume at their expected PCs.
    const middle = pc + 64, inner = pc + 128;
    const mtlr8 = (31 << 26) | (8 << 21) | (8 << 16) | (467 << 1);
    const callers = [
      translate(pc, [inc, bl(pc + 4, middle), addi(7, 3, 11), b(pc + 12, exit)]),
      translate(middle, [asm.mflr(8), bl(middle + 4, inner), inc, mtlr8, blr()])
    ];
    const nested = compile('nested blr', [inc, blr()], {base:inner, callers});
    assert.equal(nested(19, 1)[7], 29);
    nested(2, 0, {budget:2});
    nested(2, 1, {start:160});

    compile('dense boundary', ctr, {far:92, escapes:0})(10, 0);
    compile('five labels', ctr, {prefix:3, escapes:0})(8, 0);
    compile('direct jump', [inc, b(pc + 36, exit)], {escapes:0})(10, 0);
    assert.ok(reached > 0);
    console.log('Dolphin escape comparisons', {fprf, cases, reached, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
