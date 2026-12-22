// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic indirect call with two independently owned, two-entry functions.
// Compare every public entry with Dolphin's interpreter and linked C++ emitter.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {throughChain} from './call-groups.js';
import {callRegionBinder} from './call-region.js';
import {loadPrivateAssembler, privateAssembler} from './private-assembler.mjs';
import {stubAssembler} from './chain-stub.mjs';

const empty = [0, 0, 0, 0], equal = [1, 0, 1, 0], unequal = [1, 1, 1, 0];
const miss = [0, 0, 0, 1], resumed = [0, 0, 0, 2];
const stateBytes = 4480 + 8*4; // PowerPCState through GQR7
const scratchBytes = 256;
const recordSize = stateBytes + scratchBytes;
const record = (ptr, site) => ptr + 32 + recordSize*site;
const ram = 0x8010_0000, uncached = 0xc010_0000;

export {program as callProgram, initial as callInitial};

function program(asm) {
  const storeLink = (36 << 26) | (1 << 16) | 36; // stw r0,36(r1)
  const move = (31 << 26) | (7 << 21) | (3 << 16) | (7 << 11) | (444 << 1);
  const mtlr = (31 << 26) | (8 << 16) | (467 << 1);
  const compare = (31 << 26) | (5 << 16) | (6 << 11) | 64;
  const beqlr = 0x4d820020;
  const caller = [asm.stwu(1, 1, -32), asm.mflr(0), storeLink,
    asm.lwz(12, 3, 0), asm.lwz(7, 3, 4), asm.lwz(4, 3, 8), move, asm.mtctr(12), asm.bctrl(),
    asm.lwz(0, 1, 36), mtlr, asm.addi(1, 1, 32), asm.blr()];
  const callee = [asm.lwz(5, 3, 0), asm.lwz(6, 4, 0), compare, beqlr, asm.addi(7, 7, 1), asm.blr()];
  return [caller, callee].map(words => words.map(word => word >>> 0));
}

function initial(target, lr, {table = ram + 16, a = ram + 64, b = ram + 80, sp = ram + 192,
    x = 0xffffffff, y = 0x80000000, msr = 0x2032, so = false, pending = 0} = {}) {
  const state = new Uint32Array(248);
  for (let i = 0; i < 32; ++i) state[i] = 0x11110000 + i;
  state[1] = sp;
  state[3] = table;
  state[4] = b;
  state[32] = 0x5aa5ba97;
  state[33] = so ? 0xe0000000 : 0x60000000;
  state[34] = lr;
  state[35] = 0x41424344;
  state[36] = 0x00015000;
  state[37] = msr;
  state[46] = pending;
  state.fill(0xabababab, 48, 240);
  const data = new DataView(state.buffer, 176*4, scratchBytes);
  data.setUint32(64 + (a & 3), x);
  data.setUint32(80 + (b & 3), y);
  data.setUint32(196, lr ^ 4); // different from the value saved by stw
  const offset = table & 255;
  data.setUint32(offset, target);
  data.setUint32(offset + 4, a);
  data.setUint32(offset + 8, b);
  data.setUint32(offset + 12, target ^ 3);
  return state;
}

function marked({fragment, hot, second, continuation, fallback}, ptr, stopAtGuard = false) {
  const offsets = [hot, second, continuation, fallback];
  assert.equal(new Set(offsets).size, offsets.length);
  assert.ok(offsets.every(at => Number.isInteger(at) && at > 0 && at < fragment.code.length));

  // A refused call can re-enter this public function at its continuation.
  // Snapshot each site on its first visit. A later write by the original
  // body could otherwise hide a partial commit on a failing guard.
  const constant = n => [0x41, 128 | (n & 127), 128 | (n >>> 7 & 127),
    128 | (n >>> 14 & 127), 128 | (n >>> 21 & 127), (n >> 28) & 127];
  const scratch = fragment.heapBases[0] + (ram & 0x01ffffff);
  for (const [i, offset] of [...offsets.entries()].sort((a,b) => b[1] - a[1])) {
    const address = ptr + 8*i;
    const init = [...constant(address), 0x29, 3, 0, 0x50, 0x04, 0x40,
      ...constant(record(ptr, i)), 0x20, 0, ...constant(stateBytes), 0xfc, 10, 0, 0,
      ...constant(record(ptr, i) + stateBytes), ...constant(scratch), ...constant(scratchBytes),
      0xfc, 10, 0, 0, 0x0b];
    if (stopAtGuard && (offset === hot || offset === fallback))
      init.push(0x41, Number(offset === fallback), 0x0f); // return before the counter and guest effects
    fragment = instrumentSites({...fragment, sites:[{offset, address}]}, {init});
  }
  return fragment;
}

function checkRefusals(bind, {owners, words, packets}) {
  for (const [i, owner] of owners.entries()) {
    for (const entries of [[owner.entry], owner.entries.toReversed(), owners[1-i].entries])
      assert.equal(bind(owners.with(i, {...owner, entries}), words, packets), null);
    const packet = packets[i];
    assert.equal(bind(owners, words, packets.with(i, packet.with(5, 0).with(6, 0))), null);
    const indices = [0, 1, 2, 3, 4, 7];
    for (let at = 8; at < packet.length;) {
      const count = packet[at + 4];
      indices.push(at, at + 1, at + 2, at + 3, at + 4);
      at += 5;
      for (let j = 0; j < count; ++j, at += 12) {
        // PC, guest word, cycles, flags, branch destination.
        indices.push(at, at + 1, at + 2, at + 3, at + 4);
      }
    }
    for (const index of indices)
      assert.equal(bind(owners, words, packets.with(i, packet.with(index, packet[index] ^ 1))),
        null, 'packet ' + i + ' word ' + index);
    assert.equal(bind(owners, words.with(i, words[i].with(0, words[i][0] ^ 1)), packets), null);
    for (const [cycles, depth] of (i === 0 ? [[10, 3], [5, 2]] : [[4, 3], [2, 2]])) {
      const charge = [0x20, 58, 0x41, cycles, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, depth];
      const at = owner.code.findIndex((_, j) => charge.every((v, k) => owner.code[j+k] === v));
      assert.ok(at > 0);
      for (const index of [at + 3, at + 11]) {
        const code = owner.code.with(index, owner.code[index] ^ 1);
        assert.equal(bind(owners.with(i, {...owner, code}), words, packets), null, 'charge byte ' + index);
      }
    }
  }
}

export async function checkCallRegion({core, pc, asm, bigEndian, snapshot, fprf, source, upstream,
    claimEntries, base, census, worker, translate, cppRegion, splitRegion}) {
  const callee = pc + 256, nested = pc + 512, fault = pc + 768, exit = pc + 1024;
  const [callerWords, calleeWords] = program(asm);
  const binders = [0, 1, 2].map(mode => callRegionBinder(census, worker, mode));
  const expectedRam = new Uint8Array(core.ram().length);
  const ptr = core.module._malloc(32 + 4*recordSize) >>> 0;
  assert.ok(ptr && ptr % 8 === 0 && base);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer, ptr, 4);
  const raw = at => new Uint8Array(core.module.HEAPU8.buffer, at, stateBytes);
  const hits = [0, 0, 0, 0];
  let cases = 0, delegated = 0, installed = 0, invalidated = 0, guardProbes = 0;

  async function prepare(caller, leaf, {supported = true, reuse = supported} = {}) {
    const words = [caller, leaf];
    const jobs = [await translate(caller), await translate(leaf, {entry:callee})];
    assert.ok(jobs.every(job => job.fragment && job.packet && job.hash));
    const owners = claimEntries(jobs.map(job => job.fragment));
    const packets = jobs.map(job => job.packet);
    const original = structuredClone(owners);
    const variants = [];
    for (const [mode, bind] of binders.entries()) {
      const result = bind(owners, words, packets);
      if (!supported || fprf || (mode === 2 && !reuse)) {
        assert.equal(result, null);
        continue;
      }
      assert.ok(result);
      assert.deepEqual(result.fragment.entries, [pc, pc + 36]);
      assert.deepEqual(result.fragment.heapBases, owners[0].heapBases);
      assert.deepEqual(result.fragment.cold, {code:owners[0].code, relocs:owners[0].relocs});
      variants.push(result);
    }
    assert.deepEqual(owners, original);
    return {owners, words, packets, jobs, variants};
  }

  async function link({owners, variants}) {
    const wrapper = [asm.addi(11, 11, 1), asm.bl(nested + 4, pc), asm.addi(11, 11, 2), asm.b(nested + 12, exit)];
    const {fragment:outer} = await translate(wrapper, {entry:nested});
    assert.ok(outer.relocs.some(r => r.kind === 'call' && r.targetPc === pc));
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1); // privileged in user mode
    const {fragment:trap} = await translate([mfmsr, asm.blr()], {entry:fault});
    const rest = [owners[1], outer, trap];
    const handles = [{handle:cppRegion(owners[0], ...rest)}];
    for (const [i, variant] of variants.entries()) {
      handles.push({handle:splitRegion(variant.fragment, ...rest)},
        {handle:splitRegion(marked(variant, ptr), ...rest), counted:true, carry:i !== 0});
    }
    return handles;
  }

  function checkMarkers(counts, carry, entry, before, input, boundaries, label) {
    const scratch = i => new Uint8Array(core.module.HEAPU8.buffer, record(ptr, i) + stateBytes, scratchBytes);
    const first = counts[0] ? 0 : 3;
    if (entry !== nested && counts[first]) {
      assert.deepEqual(raw(record(ptr, first)), before, 'State before first effect ' + label);
      assert.deepEqual(scratch(first), new Uint8Array(input.buffer, 176*4, scratchBytes), 'Initial stack ' + label);
    }
    // The materialized control publishes PC, NPC, downcount, LR, CTR and
    // GPRs at both internal exits. Carry mode still holds them in locals.
    // Both modes commit the stack stores in original guest order.
    for (const site of [1, 2]) {
      const reference = boundaries[site];
      if (!reference) continue;
      const state = new Uint32Array(core.module.HEAPU8.buffer, record(ptr, site), stateBytes/4);
      const expected = carry ? boundaries[0] : reference;
      assert.deepEqual(state.slice(5, 37), expected.slice(0, 32), 'Boundary registers ' + label);
      assert.deepEqual([state[0], state[1], state[752/4], state[864/4], state[868/4]],
        [expected[47], expected[248], expected[249], expected[34], expected[35]], 'Boundary control ' + label);
      assert.deepEqual(scratch(site), new Uint8Array(reference.buffer, 176*4, scratchBytes), 'Boundary stack ' + label);
    }
  }

  // Use the same interpreter oracle for direct calls and queued installs.
  function compare(handles, steps, counts, options = {}) {
    const {target = callee, lr = exit + 3, entry = pc, budget = 32, status = 0, delegate = false} = options;
    const input = initial(target, lr, options);
    // The code-overlap and high stack cases write outside the oracle's
    // scratch window. Restore both areas before each implementation.
    const code = core.ram().subarray((pc & 0x01ffffff) - 40, (callee & 0x01ffffff) + 24);
    const top = core.ram().subarray(-64);
    const saved = code.slice(), savedTop = top.slice();
    const reset = () => {
      code.set(saved);
      top.set(savedTop);
      core.loadState(input, entry);
      core.setDowncount(budget);
      counters().fill(0n);
    };
    reset();
    const boundaries = [snapshot()];
    let expected;
    if (delegate) {
      ++delegated;
    } else {
      ++cases;
      for (let i = 1; i <= steps; ++i) {
        assert.equal(core.interpretOne(), Number(status === 3 && i === steps));
        // Nine caller instructions, then four or six leaf instructions.
        if (counts[1] && i === 13) boundaries[1] = snapshot();
        if (counts[2] && i === (counts[1] ? 15 : 13)) boundaries[2] = snapshot();
      }
      expected = snapshot();
      expectedRam.set(core.ram());
    }
    for (const [i, {handle, counted, carry}] of handles.entries()) {
      reset();
      const before = raw(base).slice();
      const label = [fprf, cases, delegated, i, entry, budget].join(' ');
      if (handle === undefined) {
        assert.equal(core.dispatchRegion(), 1, label);
        ++installed;
      } else {
        assert.equal(core.runRegion(handle), status, label);
      }
      const actual = snapshot();
      if (delegate && i === 0) {
        expected = actual;
        expectedRam.set(core.ram());
      }
      assert.deepEqual(actual, expected, label);
      assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
      assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
      assert.deepEqual(Array.from(counters(), Number), counted ? counts : empty, label);
      if (counted) checkMarkers(counts, carry, entry, before, input, boundaries, label);
    }
    code.set(saved);
    top.set(savedTop);
    if (!fprf) counts.forEach((n, i) => { hits[i] += n; });
    return expected;
  }

  async function checkRestore(original, handles) {
    // stwu addresses SP-32 and stw addresses SP+4. At the last
    // legal SP, both words are visible to the leaf through MEM1.
    const end = 0x80000000 + expectedRam.length;
    const edge = {sp:end - 8, a:end - 4, b:end - 40};
    const high = compare(handles, 19, unequal, {...edge, budget:17});
    assert.deepEqual([...high.slice(5, 7)], [exit + 3, end - 8]);
    compare(handles, 15, miss, {...edge, budget:16});
    compare(handles, 17, equal, {...edge, b:end - 4});
    compare(handles, 19, resumed, {sp:end - 9}); // unaligned, still entirely in MEM1

    if (!fprf) {
      // Stop at the decision itself for addresses outside the test CPU's
      // RAM. Accept the in-bounds control (0) and refuse every crossing
      // (1) before the first store, without touching unmapped memory.
      const guarded = original.variants.map(variant =>
        splitRegion(marked(variant, ptr, true), original.owners[1]));
      for (const sp of [end - 8, end - 4, end, end + 28, 0x80000000 + 28]) {
        core.loadState(initial(callee, exit + 3, {sp}), pc);
        core.setDowncount(32);
        const before = snapshot();
        expectedRam.set(core.ram());
        for (const handle of guarded) {
          assert.equal(core.runRegion(handle), Number(sp !== end - 8));
          assert.deepEqual(snapshot(), before);
          assert.equal(Buffer.compare(core.ram(), expectedRam), 0);
          ++guardProbes;
        }
      }
    }

    // The restore still has a proof when the span cannot be shared.
    // A negative displacement is separate. An unaligned second word
    // delegates, even though the first word was aligned.
    const store = (r, d) => ((36 << 26) | (r << 16) | (d & 0xffff)) >>> 0;
    const restore = d => asm.lwz(0, 1, d) >>> 0;
    const displaced = d => callerWords.with(2, store(1, d)).with(9, restore(d));
    const lower = await link(await prepare(displaced(-4), calleeWords));
    assert.equal(compare(lower, 19, unequal, {a:uncached + 156})[5], exit + 3);
    const partial = await link(await prepare(displaced(2), calleeWords));
    compare(partial, 19, resumed);

    // Replacing r1 between stores prevents a combined range check.
    // Both the leaf and the restore must use the new address.
    const rebased = await link(await prepare(callerWords.with(1, asm.mflr(1)), calleeWords));
    const changed = compare(rebased, 19, unequal, {lr:ram + 112, a:ram + 148});
    assert.deepEqual([changed[5], changed[34]], [0x11110000, 0x11110000]);

    // After an updating final store, displacement zero uses the new
    // base, whether that store was the first or second in the prefix.
    const single = callerWords.with(2, asm.lwz(8, 3, 0) >>> 0).with(9, restore(0));
    const one = await link(await prepare(single, calleeWords));
    assert.equal(compare(one, 19, unequal)[34], ram + 192);
    const update = callerWords.with(2, asm.stwu(0, 1, 36) >>> 0);
    const two = await link(await prepare(update.with(9, restore(0)), calleeWords));
    assert.equal(compare(two, 19, unequal, {a:ram + 196})[34], exit + 3);

    // Keep both existing direct controls executable when only the new
    // proof fails. A match to an earlier store is deliberately insufficient.
    for (const caller of [update, callerWords.with(9, restore(0)), callerWords.with(9, restore(32)),
      callerWords.with(2, store(3, 36)), callerWords.with(6, asm.mflr(1))]) {
      const pair = await prepare(caller, calleeWords, {reuse:false});
      compare(await link(pair), 19, unequal, {lr:ram + 144});
    }
  }

  async function checkAliases() {
    const mtlr = r => (31 << 26) | (r << 21) | (8 << 16) | (467 << 1);
    // The taken path skips the add. The continuation reads either a
    // modified caller register or an untouched incoming register.
    for (const r of [7, 10]) {
      const pair = await prepare(callerWords.with(10, mtlr(r)), calleeWords.with(4, asm.addi(r, 7, 7)));
      const handles = await link(pair);
      assert.equal(compare(handles, 17, equal, {x:0, y:0})[34], r === 7 ? ram + 64 : 0x1111000a);
      assert.equal(compare(handles, 19, unequal)[34], ram + 71);
    }
    const reordered = callerWords.with(10, asm.addi(0, 0, 123)).with(11, mtlr(0));
    assert.equal(compare(await link(await prepare(reordered, calleeWords)), 19, unequal)[34], 123);

    // Two stores to the very same word, followed by the restoring load.
    const aliased = callerWords.with(2, ((36 << 26) | (1 << 16)) >>> 0).with(9, asm.lwz(0, 1, 0) >>> 0);
    const same = await link(await prepare(aliased, calleeWords));
    assert.equal(compare(same, 19, unequal, {a:uncached + 160})[5], exit + 3);

    // Reuse the source of mtctr as an address register before bctrl.
    const move = (31 << 26) | (12 << 21) | (3 << 16) | (12 << 11) | (444 << 1);
    const changed = callerWords.with(4, asm.mtctr(12)).with(5, asm.lwz(12, 3, 4) >>> 0)
      .with(6, asm.lwz(4, 3, 8) >>> 0).with(7, move);
    const handles = await link(await prepare(changed, calleeWords));
    const state = compare(handles, 19, unequal, {target:callee + 3});
    assert.equal(state[12], ram + 64);
    assert.equal(state[35], callee + 3);
  }

  async function checkThroughChain({owners, words, jobs}) {
    const {assembleRegion, paddedUleb} = await upstream('src/aot-region-module.js');
    const {coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
    const {assemble} = coreAssembleOptions(core.module);
    const options = {...assemble, fragmentEntries:true, chain:true};
    const original = structuredClone(owners);
    const redirected = throughChain(owners);
    assert.deepEqual(owners, original);
    assert.deepEqual(redirected, owners.map(owner => {
      assert.equal(owner.relocs.filter(r => r.kind === 'dispatch').length, 1);
      return {...owner, relocs:owner.relocs.map(r =>
        r.kind === 'dispatch' ? {kind:'jump', targetPc:0, offset:r.offset} : r)};
    }));

    // The assembler places INNER and STUB after the helper imports,
    // region_chain import and public dispatcher. Each padded return_call
    // index changes by one. Preserve even the custom sections byte for byte.
    const b = assembleRegion(owners, options), t = assembleRegion(redirected, options);
    const inner = b.helpers.length + 2;
    const changed = [];
    assert.deepEqual(b.entries, [[pc, 0], [pc + 36, 0], [callee, 1], [callee + 16, 1]]);
    assert.deepEqual(t.entries, b.entries);
    assert.deepEqual(t.helpers, b.helpers);
    assert.equal(t.layout, b.layout);
    assert.equal(t.bytes.length, b.bytes.length);
    for (let i = 0; i < b.bytes.length; ++i) if (b.bytes[i] !== t.bytes[i]) changed.push(i);
    assert.equal(changed.length, 2);
    for (const i of changed) {
      assert.deepEqual([...b.bytes.slice(i-1, i+5)], [0x12, ...paddedUleb(inner)]);
      assert.deepEqual([...t.bytes.slice(i-1, i+5)], [0x12, ...paddedUleb(inner+1)]);
    }

    let checks = 0;
    const members = jobs.map(({ranges, hash}) => ({ranges, hash}));
    for (const unit of [b, t]) {
      const through = unit === t;
      const counts = () => {
        const {chained, outOfTime, noRegion, refused} = core.regionChainStats();
        return [chained, outOfTime, noRegion, refused];
      };
      function run(steps, chains, missing, {budget = 32, target = callee, enabled = true, ...state} = {}) {
        const input = initial(target, exit + 3, state);
        const reset = () => {
          core.loadState(input, pc);
          core.setDowncount(budget);
        };
        reset();
        // With chaining disabled, T stops at each member crossing.
        // Compare the actual suspended state before resuming in place.
        // The only two stores precede the first boundary in either arm.
        const slices = Array.isArray(steps) ? steps : [steps];
        const expected = slices.map(n => {
          for (let i = 0; i < n; ++i) assert.equal(core.interpretOne(), 0);
          return snapshot();
        });
        expectedRam.set(core.ram());
        reset();
        core.setRegionChaining(enabled);
        for (const [i, reference] of expected.entries()) {
          const label = [through ? 'T' : 'B', fprf, checks, i, budget].join(' ');
          const before = counts();
          assert.equal(core.dispatchRegion(), Number(slices[i] > 0), label);
          assert.deepEqual(snapshot(), reference, label);
          assert.equal(Buffer.compare(core.ram(), expectedRam), 0, 'MEM1 ' + label);
          assert.equal(core.module._DolphinWeb_RegionCallDepthForTest(-1), 0, label);
          const delta = counts().map((value, j) => value - before[j]);
          assert.deepEqual(delta, enabled ? [through ? chains : 0, 0, missing, 0] : [0, 0, 0, 1], label);
        }
        ++checks;
      }

      assert.equal(core.regionCount(), 0);
      core.setRegionsEnabled(true);
      core.setRegionChaining(true);
      try {
        words.forEach((body, i) => core.load(owners[i].entry, bigEndian(body)));
        core.queueRegion(unit.bytes, unit.entries.map(([entry]) => entry), members, unit.layout);
        core.serviceRegions();
        assert.equal(core.regionCount(), 4);
        // Downcount checks precede dispatch. Even the exact-budget cases
        // avoid the chain helper entirely at the exhausted boundary.
        for (const budget of [1, 10]) run(9, 0, 0, {budget});
        for (const budget of [11, 14]) run(13, 1, 0, {budget});
        for (const budget of [15, 16]) run(15, 1, 0, {budget});
        for (const budget of [17, 21]) run(19, 2, 0, {budget});
        run(19, 2, 1, {budget:22, target:callee + 3});
        run(13, 1, 0, {budget:14, x:0, y:0});
        run(17, 2, 0, {budget:19, x:0, y:0});
        run(17, 2, 1, {budget:20, x:0, y:0});
        run(15, 2, 1, {target:callee + 16});
        run(13, 0, 1, {target:pc + 36}); // local branch within the caller
        run(9, 0, 1, {target:exit + 3});
        run(0, 0, 0, {so:true});
        run(0, 0, 0, {msr:0x2033});
        run(0, 0, 0, {msr:0x2022});
        run(through ? [9, 6, 4] : 19, 0, 0, {enabled:false});
        run(through ? [9, 4, 4] : 17, 0, 0, {enabled:false, x:0, y:0});
        run(19, 2, 1);
      } finally {
        core.setRegionChaining(false);
        core.setRegionsEnabled(false);
        core.module._DolphinWeb_AotForgetRegionsForTest();
        assert.equal(core.regionCount(), 0);
      }
    }
    console.log('Dolphin same-module C++ chain comparisons', {fprf, checks, changedBytes:changed.length});
  }

  async function checkInstallation(original, exitMode) {
    const {coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
    const {assemble} = coreAssembleOptions(core.module);
    const {assembleRegion, snapshot:exits} = exitMode ?
      await stubAssembler(core.module, exitMode, privateAssembler) :
      await loadPrivateAssembler(readFileSync(new URL('src/aot-region-module.js', source), 'utf8'));
    const changes = [
      {at:pc + 12, reg:35, fresh:await prepare(callerWords.with(3, asm.lwz(12, 3, 12) >>> 0), calleeWords)},
      {at:callee + 16, reg:7, fresh:await prepare(callerWords, calleeWords.with(4, asm.addi(7, 7, 2)))}
    ];

    const load = pair => pair.words.forEach((words, i) => core.load(pair.owners[i].entry, bigEndian(words)));
    const queue = (pair, variant) => {
      const {owners, variants, jobs} = pair;
      const {entries, bytes} = assembleRegion([marked(variants[variant], ptr), owners[1]],
        {...assemble, fragmentEntries:true, chain:true});
      assert.deepEqual(entries, [[pc, 0], [pc + 36, 0], [callee, 1], [callee + 16, 1]]);
      core.queueRegion(bytes, entries.map(([entry]) => entry), jobs.map(({ranges, hash}) => ({ranges, hash})),
        owners[0].layout);
      core.serviceRegions();
    };

    function stale(changed) {
      // Check the unaffected member first, before touching the edited one.
      const entries = [pc, pc + 36, callee, callee + 16];
      if (changed < callee) entries.reverse();
      for (const entry of entries) {
        core.loadState(initial(callee, exit), entry);
        core.setDowncount(32);
        const before = snapshot();
        counters().fill(0n);
        expectedRam.set(core.ram());
        assert.equal(core.dispatchRegion(), 0);
        assert.deepEqual(snapshot(), before);
        assert.equal(Buffer.compare(core.ram(), expectedRam), 0);
        assert.deepEqual(Array.from(counters(), Number), empty);
      }
      assert.equal(core.regionCount(), 0);
    }

    const modes = exitMode ? [1] : original.variants.keys();
    for (const variant of modes) for (const {at, reg, fresh} of changes) {
      assert.equal(core.regionCount(), 0);
      const installedHandle = [{counted:true, carry:variant !== 0}];
      core.setRegionsEnabled(true);
      core.setRegionChaining(true);
      try {
        load(original);
        queue(original, variant);
        assert.equal(core.regionCount(), 4);
        const before = compare(installedHandle, 19, unequal);
        compare(installedHandle, 17, equal, {x:0, y:0});
        compare(installedHandle, 19, resumed, {b:ram + 81});
        if (variant === 2) {
          compare(installedHandle, 15, miss, {budget:16});
          compare(installedHandle, 19, unequal, {sp:0x80000000 + expectedRam.length - 8, budget:17});
        }
        load(fresh);
        core.invalidate(at, 4);
        stale(at);
        ++invalidated;
        // Reject old compiled bytes again if they arrive after the edit.
        queue(original, variant);
        stale(at);
        queue(fresh, variant);
        assert.equal(core.regionCount(), 4);
        const after = compare(installedHandle, 19, unequal);
        assert.notEqual(before[reg], after[reg]);
      } finally {
        core.setRegionChaining(false);
        core.setRegionsEnabled(false);
        core.module._DolphinWeb_AotForgetRegionsForTest();
        assert.equal(core.regionCount(), 0);
        load(original);
      }
    }
    if (!exitMode) return;
    // A direct completion returns to another installed unit. The first
    // lookup populates the chain cache. The second must hit it, including
    // when the target immediately takes a privileged-instruction fault.
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1);
    const trap = [mfmsr, asm.blr()];
    const job = await translate(trap, {entry:fault});
    const unit = assembleRegion([job.fragment], {...assemble, fragmentEntries:true, chain:true});
    const live = [{counted:true, carry:true}];
    assert.equal(core.regionCount(), 0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      load(original);
      core.load(fault, bigEndian(trap));
      queue(original, 1);
      const {ranges, hash} = job;
      core.queueRegion(unit.bytes, [fault], [{ranges, hash}], job.fragment.layout);
      core.serviceRegions();
      assert.equal(core.regionCount(), 5);
      const before = exitMode === 'hits' && exits();
      const state = {lr:fault, msr:0x6032};
      compare(live, 15, miss, {...state, budget:16});
      compare(live, 19, unequal, {...state, budget:21});
      const chained = core.regionChainStats().chained;
      for (let i = 0; i < 2; ++i) {
        compare(live, 20, unequal, {...state, status:3});
        assert.equal(core.regionChainStats().chained, chained + i + 1);
      }
      if (before) {
        assert.ok(before.refused > 0);
        assert.deepEqual(exits(), {...before, hit:before.hit + 1, miss:before.miss + 1});
      }
    } finally {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      core.module._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(), 0);
    }
  }

  try {
    await prepare(callerWords.with(6, asm.ori(3, 7, 0)), calleeWords, {supported:false});
    await prepare(callerWords, calleeWords.with(4, asm.ori(7, 7, 1)), {supported:false});
    await prepare(callerWords, calleeWords.with(4, asm.addi(1, 1, 4)), {supported:false}); // changes the restore address
    const original = await prepare(callerWords, calleeWords);
    if (!fprf) {
      checkRefusals(binders[0], original);
      checkRefusals(binders[2], original);
      assert.ok(original.variants[2].hot < original.variants[1].hot);
      assert.notDeepEqual(original.variants[0].fragment.code, original.variants[1].fragment.code);
    }
    const handles = await link(original);
    const run = (steps, counts, options) => compare(handles, steps, counts, options);

    // mtctr and mtlr each cost two cycles. Stop at 10, 14, 16, and
    // 19 (equal) or 21 (unequal), including an exact and a partial budget.
    for (const budget of [-1, 0, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 64]) {
      const taken = run(budget <= 10 ? 9 : budget <= 14 ? 13 : 17,
        budget <= 14 ? miss : budget <= 16 ? resumed : equal, {x:0, y:0, budget});
      assert.equal(taken[249] | 0, budget - (budget <= 10 ? 10 : budget <= 14 ? 14 : 19));
      const other = run(budget <= 10 ? 9 : budget <= 14 ? 13 : budget <= 16 ? 15 : 19,
        budget <= 16 ? miss : unequal, {budget});
      assert.equal(other[249] | 0, budget - (budget <= 10 ? 10 : budget <= 14 ? 14 : budget <= 16 ? 16 : 21));
    }

    for (let low = 0; low < 4; ++low) {
      const target = callee + low;
      const actual = run(19, unequal, {target, x:1, y:0xffffffff});
      assert.equal(actual[35], target);
      assert.equal(actual[34], exit + 3);
      assert.equal(actual[47], exit);
      assert.equal(run(9, miss, {target:exit + low})[47], exit);
    }
    // A miss may reach a different public entry or find the continuation
    // within the private caller itself. Only the former needs a second guard.
    run(15, resumed, {target:callee + 16});
    run(13, miss, {target:pc + 36});
    run(4, miss, {entry:pc + 36, sp:ram + 160});
    run(6, empty, {entry:callee});
    run(2, empty, {entry:callee + 16});
    run(23, [1, 1, 1, 1], {lr:pc + 36, budget:26});
    run(23, unequal, {lr:callee, budget:25});
    run(21, unequal, {lr:callee + 16, budget:23});
    run(28, [1, 1, 1, 1], {lr:pc, budget:22});
    run(38, [2, 2, 2, 0], {lr:pc, table:ram + 64, budget:40});

    // Independent cached and uncached views. Forward stack stores to
    // either leaf operand, but reject aliases read before the call.
    for (const view of [ram, uncached]) {
      run(19, unequal, {table:view + 16});
      run(17, equal, {a:view + 80});
      run(19, unequal, {a:view + 160});
      run(19, unequal, {b:view + 196});
      run(17, equal, {a:view + 160, b:ram + 160});
      run(9, miss, {table:view + 160});
      run(9, miss, {table:view + 196});
    }
    const end = 0x80000000 + expectedRam.length;
    for (const options of [{table:ram + 17}, {a:ram + 66}, {b:ram + 83}, {sp:ram + 193},
      {sp:uncached + 192}, {a:0x00100040}, {b:end - 1},
      {a:end}]) run(19, resumed, options);

    // Overwriting a member instruction must miss, even if the word
    // being restored is identical to the instruction already there.
    run(19, resumed, {sp:pc - 4});
    run(19, resumed, {sp:callee - 4, lr:calleeWords[0]});
    run(19, unequal, {msr:0x32});
    run(0, empty, {msr:0x2033, status:4});
    run(0, miss, {so:true, status:1});

    // A real outstanding Wasm call must unwind on a mismatched return.
    // The leaf's LR names the inner continuation, not the wrapper's.
    run(2, empty, {entry:nested, budget:2});
    run(11, miss, {entry:nested, budget:12});
    run(17, miss, {entry:nested, budget:18});
    assert.equal(run(17, miss, {entry:nested})[47], pc + 36);
    assert.equal(run(15, miss, {entry:nested, x:0, y:0})[47], pc + 36);

    // Trap on an actual privileged instruction after either a successful
    // continuation or a refused target, with an exact-budget control.
    run(19, unequal, {lr:fault, msr:0x6032, budget:21});
    run(20, unequal, {lr:fault, msr:0x6032, status:3});
    run(10, miss, {target:fault, msr:0x6032, status:3});
    run(12, miss, {entry:nested, target:fault, msr:0x6032, status:3});

    // Forcing entry with a pending fault or translation disabled can
    // disagree with single stepping even in the unmodified C++ module.
    // These cases verify untouched delegation only.
    if (!fprf) {
      for (const pending of [8, 32, 128]) run(0, resumed, {pending, delegate:true});
      run(0, resumed, {msr:0x2022, delegate:true});
      assert.ok(hits.every(n => n > 0));
    }
    await checkRestore(original, handles);
    await checkThroughChain(original);
    await checkAliases();
    if (!fprf) {
      await checkInstallation(original);
      if (process.env.DOLPHIN_CHAIN_STUB === '1')
        for (const mode of ['control','timing','hits']) await checkInstallation(original, mode);
    }
    console.log('Dolphin guarded call comparisons', {fprf, cases, delegated, hits, installed, invalidated, guardProbes});
  } finally {
    core.module._free(ptr);
  }
}
