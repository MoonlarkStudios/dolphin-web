// SPDX-License-Identifier: GPL-2.0-or-later
// Two independently addressable blocks, both ending in a return via LR.
// Use only synthetic guest words translated by the linked Dolphin core.
import assert from 'node:assert/strict';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {wordReturnBinder, wordReturnCompiler} from './word-return.js';

const cached = 0x8010_0000, uncached = 0xc010_0000, outside = 0x0010_0000;
const stateBytes = 4480 + 8*4; // PowerPCState through GQR7
const empty = [0, 0, 0], first = [1, 0, 0], both = [1, 1, 0], side = [0, 1, 0], miss = [0, 0, 1];

function program(asm, {x = 5, y = 6, left = x, right = y, ra = 3, rb = 4, da = -4, db = 8,
    field = 0, equal = true, add = asm.addi(7, 7, 1)} = {}) {
  const cmplw = (31 << 26) | (field << 23) | (left << 16) | (right << 11) | 64;
  const bclr = (19 << 26) | ((equal ? 12 : 4) << 21) | ((4*field + 2) << 16) | 32;
  return [asm.lwz(x, ra, da), asm.lwz(y, rb, db), cmplw, bclr, add, asm.blr()].map(w => w >>> 0);
}

function initial(exit, {a = cached + 16, b = cached + 32, x = 0x80000001, y = 0x7fffffff,
    lr = exit, msr = 0x2032, so = false, pending = 0, regs = {}}) {
  const state = new Uint32Array(248);
  for (let i = 0; i < 32; ++i) state[i] = 0x11110000 + i;
  state[3] = a + 4;
  state[4] = b - 8;
  state[7] = 0xffffffff;
  state[32] = 0x5aa5ba97;
  state[33] = so ? 0xe0000000 : 0x60000000;
  state[34] = lr + 3;
  state[35] = 0x41424344;
  state[36] = 0x00015000;
  state[37] = msr;
  state[46] = pending;
  state.fill(0xabababab, 48, 240);
  const bytes = new DataView(state.buffer, 176*4, 256);
  bytes.setUint32(16 + (a & 3), x);
  bytes.setUint32(32 + (b & 3), y);
  return Object.assign(state, regs);
}

function marked({fragment, hot, second, fallback}, ptr) {
  const offsets = [hot, second, fallback];
  assert.equal(new Set(offsets).size, 3);
  assert.ok(offsets.every(at => Number.isInteger(at) && at > 0 && at < fragment.code.length));
  // Snapshot the raw state before the private function can overwrite an
  // accidental write. This marker excludes successful dispatches via LR.
  const constant = n => [0x41, 128 | (n & 127), 128 | (n >>> 7 & 127),
    128 | (n >>> 14 & 127), 128 | (n >>> 21 & 127), (n >> 28) & 127];
  const init = [...constant(ptr + 24), 0x20, 0, ...constant(stateBytes), 0xfc, 10, 0, 0];
  for (const [i, offset] of [...offsets.entries()].sort((a,b) => b[1] - a[1])) {
    const sites = [{offset, address:ptr + 8*i}];
    fragment = instrumentSites({...fragment, sites}, offset === fallback ? {init} : {});
  }
  return fragment;
}

function checkRefusals(bind, owner, words, packet) {
  for (const index of [0, 1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 61, 62, 63, 64, 65]) {
    const corrupt = packet.slice();
    corrupt[index] ^= 1;
    assert.equal(bind(owner, words, corrupt), null, 'packet word ' + index);
  }
  for (const at of [13, 25, 37, 49, 66, 78]) {
    for (let i = at; i < at + 5; ++i) {
      const corrupt = packet.slice();
      corrupt[i] ^= 1;
      assert.equal(bind(owner, words, corrupt), null, 'instruction word ' + i);
    }
  }
  assert.equal(bind({...owner, entries:[owner.entry]}, words, packet), null);
  assert.equal(bind({...owner, entries:owner.entries.toReversed()}, words, packet), null);
  assert.equal(bind(owner, words.with(4, words[4] ^ 1), packet), null);
  // The two budget branches leave different enclosing blocks. Corrupt
  // each cycle count and each exit depth in the original C++ code.
  for (const [cycles, depth] of [[4, 3], [2, 2]]) {
    const charge = [0x20, 58, 0x41, cycles, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, depth];
    const at = owner.code.findIndex((_, i) => charge.every((v, j) => owner.code[i+j] === v));
    assert.ok(at > 0);
    for (const index of [at + 3, at + 11]) {
      const code = owner.code.slice();
      code[index] ^= 1;
      assert.equal(bind({...owner, code}, words, packet), null, 'charge byte ' + index);
    }
  }
}

export async function checkWordReturns({core, pc, asm, bigEndian, mask, snapshot, cppRegion,
    splitRegion, fprf, translate, claimEntries, base, census, worker, identity, regionHash}) {
  const bind = wordReturnBinder(census, worker);
  const live = wordReturnCompiler(census, worker, {identity, regionHash,
    readWords:(at, n) => readWords(core, at, n)});
  const ptr = core.module._malloc(24 + stateBytes) >>> 0;
  assert.ok(ptr && ptr % 8 === 0 && base);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer, ptr, 3);
  const raw = at => new Uint8Array(core.module.HEAPU8.buffer, at, stateBytes);
  const ram = new Uint8Array(core.ram().length);
  const next = pc + 16, caller = pc + 128, exit = pc + 1024;
  const hits = [0, 0, 0];
  let programs = 0, refused = 0, cases = 0, delegated = 0;

  async function prepare(shape, supported = true) {
    const words = program(asm, shape);
    const job = await translate(words);
    assert.ok(job.fragment && job.packet);
    const [owner] = claimEntries([job.fragment]);
    const original = structuredClone(owner);
    const result = bind(owner, words, job.packet);
    assert.deepEqual(live(job, words)?.(owner) ?? null, result);
    if (!supported || fprf) {
      assert.equal(result, null);
      ++refused;
    } else {
      assert.ok(result, 'Missing word return ' + programs);
      assert.deepEqual(result.fragment.entries, [pc, next]);
      assert.deepEqual(result.fragment.heapBases, owner.heapBases);
      assert.deepEqual(result.fragment.cold, {code:owner.code, relocs:owner.relocs});
      if (!programs) {
        checkRefusals(bind, owner, words, job.packet);
        assert.equal(live({...job, resume:true}, words), null);
        // Translation may stop at the second return before the source
        // range ends. The live binder must still recheck the entire tail.
        const source = [...words, asm.nop()];
        const extended = await translate(source);
        const [extendedOwner] = claimEntries([extended.fragment]);
        const replace = live(extended, source);
        assert.equal(replace(owner), null);
        assert.deepEqual(replace(extendedOwner), result);
        try {
          core.load(pc + 24, bigEndian([asm.blr()]));
          assert.equal(replace(extendedOwner), null);
        } finally {
          core.load(pc + 24, bigEndian([asm.nop()]));
        }
      }
    }
    assert.deepEqual(owner, original);
    if (!supported) return;
    ++programs;
    const handles = new Map();
    function link(call) {
      if (handles.has(call)) return handles.get(call);
      const callers = [];
      if (call) {
        const code = [asm.addi(11, 11, 1), asm.bl(caller + 4, call),
          asm.addi(11, 11, 2), asm.b(caller + 12, exit)];
        core.load(caller, bigEndian(code));
        core.loadState(initial(exit, {}), caller);
        const fragment = core.translate(caller, {mask, ranges:[[caller, caller + 4*code.length]]});
        assert.ok(fragment?.relocs.some(r => r.kind === 'call' && r.targetPc === call));
        callers.push({...fragment, layout:owner.layout});
      }
      const group = [cppRegion(...callers, owner)];
      if (result) group.push(splitRegion(...callers, result.fragment),
        splitRegion(...callers, marked(result, ptr)));
      handles.set(call, group);
      return group;
    }

    return (steps, counts, options = {}) => {
      const {call, entry = call ? caller : pc, budget = 32, status = 0, delegate = false} = options;
      const group = link(call);
      const input = initial(exit, options);
      const reset = () => {
        core.loadState(input, entry);
        core.setDowncount(budget);
      };
      reset();
      assert.deepEqual(readWords(core, pc, words.length), words);
      ram.set(core.ram());
      let expected;
      if (delegate) {
        // Bypassing the production dispatcher with pending faults is
        // outside the interpreter contract. Verify exact C++ delegation.
        ++delegated;
      } else {
        for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), 0);
        expected = snapshot();
        assert.equal(expected[249] | 0, (budget - steps) | 0);
        assert.equal(expected[34], call ? caller + 8 : input[34]);
        assert.equal(Buffer.compare(core.ram(), ram), 0);
        ++cases;
      }
      for (const [i, handle] of group.entries()) {
        reset();
        counters().fill(0n);
        const before = raw(base).slice();
        const label = [fprf, programs, cases, delegated, i, entry, budget].join(' ');
        assert.equal(core.runRegion(handle), status, label);
        const actual = snapshot();
        if (delegate && i === 0) expected = actual;
        assert.deepEqual(actual, expected, label);
        assert.equal(Buffer.compare(core.ram(), ram), 0, 'MEM1 ' + label);
        assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
        assert.deepEqual(Array.from(counters(), Number), i === 2 ? counts : empty, label);
        if (i === 2 && !call && counts[2] && !counts[0] && !counts[1])
          assert.deepEqual(raw(ptr + 24), before, 'State before fallback ' + label);
      }
      if (result) counts.forEach((n, i) => { hits[i] += n; });
      return expected;
    };
  }

  try {
    const run = await prepare({});
    const equal = {x:0xffffffff, y:0xffffffff};
    for (const budget of [0, 1, 3, 4, 5, 6, 7, 128]) {
      const stop = budget <= 4;
      const taken = run(4, first, {...equal, budget});
      assert.equal(taken[47], exit);
      assert.equal(taken[7], 0xffffffff);
      const fallthrough = run(stop ? 4 : 6, stop ? first : both, {budget});
      assert.equal(fallthrough[47], stop ? next : exit);
      assert.equal(fallthrough[7], stop ? 0xffffffff : 0);
    }

    // All low bits are legal for lwz. Swap the cached and uncached
    // views independently, including two reads of the very same bytes.
    for (const a of [cached, uncached]) for (const b of [cached, uncached]) {
      for (let low = 0; low < 4; ++low) {
        const state = run(6, both, {a:a + 16 + low, b:b + 32 + (3-low)});
        assert.deepEqual([...state.slice(5, 7)], [0x80000001, 0x7fffffff]);
      }
      run(4, first, {a:a + 16, b:b + 16});
    }
    for (const start of [0x80000000, 0xc0000000]) {
      const end = start + ram.length;
      run(4, first, {a:start, b:end - 4, budget:4});
      for (const at of [end - 3, end - 1, end]) {
        run(4, miss, {a:at, budget:4});
        run(4, miss, {b:at, budget:4});
      }
    }
    run(6, miss, {a:outside});
    run(6, miss, {b:outside});
    run(6, miss, {a:0xfffffffc}); // 0 - 4
    run(6, miss, {b:4}); // 0xfffffffc + 8
    run(6, both, {msr:0x32});
    run(0, empty, {msr:0x2033, status:4});
    run(0, miss, {so:true, status:1});
    run(0, miss, {so:true, status:1, entry:next});
    run(2, miss, {msr:0x2022, entry:next});
    if (!fprf) for (const pending of [8, 32, 128])
      run(0, miss, {pending, delegate:true});

    // The second block has its own public entry. The first block's
    // address guards cannot reject an entry that skips both loads.
    for (const budget of [1, 2, 3, 64]) run(2, side, {entry:next, a:outside, b:outside, budget});
    run(12, [3, 0, 0], {...equal, lr:pc, budget:9});
    run(10, [2, 1, 0], {lr:pc, budget:9});
    run(10, [1, 3, 0], {...equal, lr:next, budget:9});
    run(8, [0, 4, 0], {lr:next, entry:next, budget:8});
    run(6, [1, 1, 0], {lr:pc, entry:next, budget:6});

    // A real Wasm call targets each entry. Exhaustion at a block
    // boundary takes precedence over resuming the caller at its LR.
    run(2, empty, {call:pc, budget:2});
    run(6, first, {...equal, call:pc, budget:6});
    run(8, first, {...equal, call:pc, budget:7});
    run(6, first, {call:pc, budget:6});
    run(8, both, {call:pc, budget:8});
    run(10, both, {call:pc, budget:9});
    run(10, miss, {call:pc, b:outside});
    run(4, side, {call:next, budget:4});
    run(6, side, {call:next, budget:5});

    for (let field = 0; field < 8; ++field) {
      const compare = await prepare({field, equal:false, left:6, right:5, add:asm.addi(5, 6, -1)});
      compare(4, first);
      compare(4, first, {x:0, y:0xffffffff});
      assert.equal(compare(6, both, {x:0, y:0})[5], 0xffffffff);
    }
    // A load may overwrite its own base. The second load may overwrite
    // the first result. The side-entry addi can also use r0 as literal 0.
    const bases = await prepare({x:3, y:4, add:asm.addi(4, 3, -32768)});
    bases(6, both);
    bases(4, first, equal);
    // Recheck the addresses on every backedge. Either load or the add
    // can change a base. On a later refusal the private function must
    // observe the updated PC, budget and registers, including the add.
    bases(8, [2, 0, 0], {lr:pc, budget:8, x:cached + 20, y:cached + 20});
    bases(8, [1, 0, 1], {lr:pc, budget:8, x:outside, y:outside});
    bases(10, [1, 1, 1], {lr:pc, budget:10, x:outside, y:outside + 12});
    bases(6, [0, 1, 1], {entry:next, lr:pc, budget:6, a:outside});
    const same = await prepare({x:12, y:12, add:asm.addi(12, 0, -1)});
    assert.equal(same(4, first)[12], 0x7fffffff);
    assert.equal(same(2, side, {entry:next})[12], 0xffffffff);
    const limits = await prepare({x:0, y:31, da:32767, db:-32768, add:asm.addi(31, 31, 32767)});
    limits(6, both, {regs:{3:cached + 16 - 32767, 4:uncached + 32 + 32768}});
    for (const start of [0x80000000, 0xc0000000])
      limits(4, first, {regs:{3:start + 64 - 32767, 4:start + 64 + 32768}});
    const live = await prepare({left:0, right:31, add:asm.addi(0, 5, 1)});
    live(6, both);
    live(4, first, {regs:{0:33, 31:33}});
    const zero = await prepare({x:0, rb:0});
    zero(4, miss, {budget:4});
    await prepare({x:4}, false); // second address depends on the first load
    if (!fprf) assert.ok(hits.every(n => n > 0));
    console.log('Dolphin word-return comparisons', {fprf, programs, cases, delegated, refused, hits});
  } finally {
    core.module._free(ptr);
  }
}
