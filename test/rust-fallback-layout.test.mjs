// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {combinePaired, splitDispatch} from './rust-regions/fallback-layout.js';

const zero = [128, 128, 128, 128, 0];
const flush = [32, 0, 32, 56, 54, 2, 0, 32, 0, 32, 56, 54, 2, 4, 32, 0, 32, 58, 54, 2, 240, 5];
const miss = [...flush, 32, 63, 32, 0, 40, 2, 160, 145, 5, 65, 0, 71, 113, 4, 64, 65, 3, 15, 11];
const call = [32, 0, 18, ...zero];
const inserted = [1, 1, 1];

function original() {
  const start = [9, 3, 127, 2, 126, 1, 124, 1, 127, 32, 127, 16, 124, 3, 127, 4, 123, 2, 127,
    2, 64, 3, 64, ...inserted,
    // Return 8 on leakage of i32 scratch, returning or SIMD scratch across frames.
    32, 1, 32, 63, 114, 32, 59, 253, 83, 114, 4, 64, 65, 8, 15, 11, ...miss];
  const code = Uint8Array.of(...start, ...call, 11, 11, ...flush, 65, 0, 11);
  return {entry:64, entries:[64], layout:0x225b3795, heapBases:[256, 512], code,
    relocs:[{kind:'hint', likely:false, offset:36}, {kind:'dispatch', offset:start.length + 3}]};
}

function paired() {
  const f = original();
  const start = [5, 58, 127, 4, 123, 3, 127, 32, 123, 30, 127, 3, 64, 2, 64,
    65, ...zero, 26, 65, 1, 34, 1, 33, 63, 65, 1, 253, 17, 33, 59,
    65, 0, 4, 64];
  const leave = [5, 11, 65, 0, 4, 64, 65, 3, 15, 11, 11];
  const code = Uint8Array.of(...start, ...leave, ...call, 11, 0, 11);
  const prefix = Uint8Array.of(...inserted, ...code);
  code[17] = 130; // install RAM base 256
  const relocs = [{kind:'heap', name:'ram_base', form:'const', offset:16},
    {kind:'cold', offset:start.length + leave.length + 3}];
  const fragment = {...f, code, relocs, cold:{code:f.code, relocs:f.relocs}};
  return {fragment, prefix, hot:start.length + 1, cold:start.length, interpreted:24, fallback:26};
}

// Link only the two tail-call kinds in these fixtures. A dispatch returns 17.
function run(f) {
  const bodies = f.cold ? [f, f.cold] : [f];
  const size = n => n < 128 ? [n] : [128 | (n & 127), n >> 7];
  const sized = a => [...size(a.length), ...a];
  const code = bodies.flatMap(body => {
    const bytes = body.code.slice();
    for (const r of body.relocs) {
      if (r.kind === 'dispatch') bytes[r.offset] |= bodies.length;
      if (r.kind === 'cold') bytes[r.offset] |= 1;
    }
    return sized(bytes);
  });
  const count = bodies.length + 1;
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0, 1,6,1,96,1,127,1,127,
    3,count+1,count,...new Uint8Array(count), 5,3,1,0,2, 7,5,1,1,102,0,0,
    10,...sized([count, ...code, 4,0,65,17,11]));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f(0);
}

test('dispatch shim moves only the dispatch relocation on a pinned original', () => {
  const f = original();
  f.entries.push(68);
  const before = structuredClone(f), out = splitDispatch(f);
  assert.deepEqual(f, before);
  assert.equal(out.code, f.code);
  assert.equal(out.entries, f.entries);
  assert.deepEqual(out.relocs, [f.relocs[0], {kind:'cold', offset:f.relocs[1].offset}]);
  assert.deepEqual(out.cold.relocs, [{kind:'dispatch', offset:4}]);
  assert.equal(run(out), 17);
  assert.equal(run(f), 17);
  assert.equal(splitDispatch(out), null);
});

test('combined body has fresh locals, intact ownership and shifted markers and sites', () => {
  const input = paired(), before = structuredClone(input);
  const merged = combinePaired(input);
  const {fragment:f} = merged;
  assert.deepEqual(input, before);
  assert.equal(merged.prefix, input.prefix);
  assert.equal(f.entries, input.fragment.entries);
  assert.equal('cold' in f, false);
  assert.equal(merged.hot, input.hot + 12);
  assert.equal(merged.cold, input.cold + 12);
  assert.equal(f.code[merged.cold], 5);
  assert.equal(f.code[merged.hot], 11);
  const delta = merged.fallback - input.fallback;
  assert.equal(merged.interpreted, input.interpreted + delta);
  assert.deepEqual(f.code.slice(19 + delta), input.fragment.cold.code.slice(19));
  assert.deepEqual(f.relocs, [{...input.fragment.relocs[0], offset:28},
    ...input.fragment.cold.relocs.map(r => ({...r, offset:r.offset + delta}))]);
  assert.equal(run(input.fragment), 17);
  assert.equal(run(f), 17);
});

test('ambiguous relocation, declaration or exit refuses without modifying the input', () => {
  for (const mutate of [
    f => f.relocs.pop(), f => f.relocs.push({...f.relocs[1]}), f => --f.relocs[1].offset,
    f => f.code[6] ^= 1, f => f.code[f.relocs[1].offset] ^= 1, f => f.code[f.code.length-2] ^= 1,
  ]) {
    const f = original();
    mutate(f);
    assert.equal(splitDispatch(f), null);
  }
  for (const mutate of [
    r => r.fragment.code[2] ^= 1, r => r.fragment.cold.code[17] = 3,
    r => r.fragment.relocs.push({...r.fragment.relocs[1]}),
    r => r.fragment.cold.relocs[0].offset = 1,
    r => r.fragment.code[r.fragment.code.length-2] ^= 1,
    r => r.prefix[0] ^= 1, r => ++r.hot, r => r.interpreted = r.fallback,
  ]) {
    const input = paired();
    mutate(input);
    const before = structuredClone(input);
    assert.equal(combinePaired(input), null);
    assert.deepEqual(input, before);
  }
});
