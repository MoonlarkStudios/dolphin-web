// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createSourceSnapshot} from './source-snapshot.js';

const entry = 0x8000_0040, layout = 0xf123_4567;
const ram = 64, offset = ram + 64;

// Synthetic hash with collisions. A matching hash cannot substitute for
// comparing the saved and current words when claiming an entry.
function regionHash(read, [[start, end]]) {
  let sum = 0;
  for (let at = start; at < end; at += 4) sum = (sum + read(at)) >>> 0;
  return sum.toString(16).padStart(16, '0');
}

function fixture(count = 4) {
  const buffer = new SharedArrayBuffer(offset + 4 * count);
  const key = {compilerVersion:37, codegenMask:2284257280};
  const bases = [ram, 48], state = [0, 4, 752, 1];
  const core = {
    HEAPU8:new Uint8Array(buffer), _malloc:() => 16, _free() {},
    _DolphinWeb_AotRamReady:() => 1, _DolphinWeb_AotLayoutHash:() => layout | 0,
    _DolphinWeb_JitStateLayout:p => new Uint32Array(buffer, p, 4).set(state)
  };
  const memory = new DataView(buffer, offset);
  const words = Uint32Array.from({length:count}, (_, i) => 0x8765_4321 + i);
  words.forEach((w, i) => memory.setUint32(4 * i, w));
  const ranges = [[entry, entry + 4 * count]];
  const plan = {entry, ranges, hash:regionHash(at => words[(at - entry) / 4], ranges)};
  const fragment = {entry, layout, heapBases:[...bases], entries:[entry, entry + 8], code:Uint8Array.of(1)};
  const result = {entry, fragment};
  const owner = {...fragment, entries:[...fragment.entries]};
  const calls = [];
  const context = {core, key, bases, state, memory, words, plan, result, owner, calls, classify:() => 1};
  const helpers = {coreAotKeyParts:() => key, coreHeapBases:() => bases, regionHash};
  const snapshot = createSourceSnapshot(core, helpers, (at, copy) => {
    calls.push({at, copy});
    return context.classify(copy);
  });
  return Object.assign(context, {identity:snapshot.identity,
    remember:() => snapshot.remember(plan, result), category:() => snapshot.category(owner)});
}

test('a change after the last group invalidates the session identity', () => {
  const f = fixture();
  assert.throws(f.identity, /session/);
  f.remember();
  assert.equal(f.category(), 1);
  f.bases[1] += 4;
  assert.throws(f.identity, /session/);
});

test('claims the original code with fresh, private, numeric PowerPC words', () => {
  for (let bin = 1; bin <= 10; ++bin) {
    const f = fixture(bin === 10 ? 4096 : 4);
    f.classify = () => bin;
    f.remember();
    assert.equal(f.category(), bin);
    assert.equal(f.calls.length, 1);
    const [{at, copy}] = f.calls;
    assert.ok(at === entry && copy instanceof Uint32Array && copy.buffer instanceof ArrayBuffer);
    assert.ok(copy.length === f.words.length && f.words.every((w, i) => w === copy[i]));
    assert.deepEqual(f.identity(), {...f.key, layout, stateLayout:f.state});
  }
});

test('continuations, resumed or trimmed primaries, copied bodies and direct entry mismatches', () => {
  const f = fixture();
  f.result.continuations = [{code:f.owner.code.slice()}];
  f.remember();
  assert.equal(f.category(), 11);
  f.owner.code = f.result.continuations[0].code;
  assert.equal(f.category(), 0);
  assert.equal(f.calls.length, 0);
  const resumed = fixture();
  resumed.result.resume = () => {};
  resumed.remember();
  assert.equal(resumed.category(), 11);
  const trimmed = fixture();
  trimmed.remember();
  trimmed.owner.entries.pop();
  assert.equal(trimmed.category(), 11);
  assert.equal(trimmed.calls.length, 0);
  const missing = fixture();
  missing.result.fragment.entries.pop();
  missing.owner.entries.pop();
  missing.remember();
  assert.equal(missing.category(), 14);
  const duplicate = fixture();
  duplicate.remember();
  duplicate.remember();
  assert.equal(duplicate.category(), 13);
});

test('requires a single bounded aligned MEM1 range with a real hash', () => {
  for (const ranges of [[], [[entry, entry]], [[entry + 4, entry + 16]], [[entry, entry + 5]],
    [[entry, entry + 4], [entry + 4, entry + 16]], [[entry, entry + 4097 * 4]], [[entry, 0x8180_0004]]]) {
    const f = fixture();
    f.plan.ranges = ranges;
    f.remember();
    assert.equal(f.category(), 12);
  }
  for (const hash of [undefined, '0000000000000000', 'x']) {
    const f = fixture();
    f.plan.hash = hash;
    f.remember();
    assert.equal(f.category(), 12);
  }
});

test('rejects stale plans, source, translation identity and original ownership', () => {
  for (const change of [
    f => ++f.key.codegenMask, f => ++f.key.compilerVersion, f => ++f.state[2],
    f => f.bases[0] += 4, f => f.core._DolphinWeb_AotLayoutHash = () => layout + 1,
    f => f.core._DolphinWeb_AotRamReady = () => 0,
    f => ++f.owner.layout, f => f.owner.heapBases[1] += 4,
    f => f.result.fragment.entries.pop(), f => f.result.codeChanged = true,
    f => f.plan.ranges[0][1] -= 4, f => f.plan.hash = null, f => f.owner.entry += 4,
    f => f.memory.setUint32(0, 0),
    f => { f.memory.setUint32(0, f.words[1]); f.memory.setUint32(4, f.words[0]); }
  ]) {
    const f = fixture();
    f.remember();
    change(f);
    assert.equal(f.category(), 13);
    assert.equal(f.calls.length, 0);
  }
  const stale = fixture();
  stale.memory.setUint32(0, 0);
  stale.remember();
  stale.memory.setUint32(0, stale.words[0]);
  assert.equal(stale.category(), 13);
});

test('rejects writes during inspection and invalid classifier responses', () => {
  const f = fixture();
  f.remember();
  f.classify = () => { f.memory.setUint32(0, 0); return 1; };
  assert.equal(f.category(), 13);
  const bad = fixture();
  bad.remember();
  for (const bin of [0, 11, 2.5, NaN]) {
    bad.classify = () => bin;
    assert.throws(bad.category, /Invalid source category/);
  }
  bad.classify = () => { throw Error('private input'); };
  assert.throws(bad.category, {message:'Source classifier failed'});
});
