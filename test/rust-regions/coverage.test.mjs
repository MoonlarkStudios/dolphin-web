// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {createCoverage} from './coverage.js';

const file = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const worker = new WebAssembly.Module(readFileSync(file));
const load = [0x20, 0, 0x28, 2, 20, 0x21, 8];
const overwrite = [0x41, 1, 0x21, 8];
const locals = [1, 9, 0x7f];
const fragment = (entry, code = Uint8Array.of(...locals, 1, 0x0b)) =>
  ({entry, entries:[entry], code, relocs:[], layout:1, heapBases:[120, 180]});

test('assembly keeps every identity and byte, snapshots own their pairs and use all claimed entries', () => {
  const {inspect, snapshot} = createCoverage(worker);
  assert.throws(snapshot, /unavailable/);
  const a = {...fragment(0x80000010), entries:[0x80000010, 4]};
  const b = fragment(0x80000008, Uint8Array.of(...locals, ...load, ...overwrite, 0x0b));
  const inputs = [a, b];
  const before = structuredClone(inputs);
  Object.freeze(a.entries);
  Object.freeze(a);
  Object.freeze(b);
  Object.freeze(inputs);
  assert.equal(inspect(inputs), inputs);
  assert.equal(inputs[0], a);
  assert.equal(inputs[1], b);
  assert.deepEqual(inputs, before);
  const first = snapshot();
  first[0][1] = 99;
  first.pop();
  inspect([fragment(0xabcdef00)]);
  assert.deepEqual(snapshot(), [
    ['r00000004_f80000010', 0], ['r00000004_f80000008', 1], ['rabcdef00_fabcdef00', 0]
  ]);
});

test('size bits use original bytes even when a shrink crosses the boundary', () => {
  const {inspect, snapshot} = createCoverage(worker);
  for (const n of [1023, 1024, 4095, 4096, 16383, 16384]) {
    const code = new Uint8Array(n).fill(1);
    code.set([...locals, ...load, ...overwrite]);
    code[n - 1] = 0x0b;
    inspect([fragment(4 * n, code)]);
  }
  assert.deepEqual(snapshot().map(([, flags]) => flags), [1, 33, 33, 65, 65, 97]);
});

// The actual worker recognizes these synthetic region heads. Keep the
// forward and tables cases separate to detect a change in bit order.
const frame = [
  9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f,
  0x20, 0, 0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b,
  0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20, 0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
  2, 0x40, 3, 0x40, 2, 0x40
];
const labels = n => Array.from({length:n}, () => [2, 0x40]).flat();
const head = n => [...frame, ...labels(n), 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78,
  0x0e, n, ...Array.from({length:n}, (_, i) => i), n, 0x0b];
const end = [0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

test('real passes independently classify overlapping and distinct opportunities', () => {
  const guards = [0x41, 1, 0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73,
    0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71, 0x41, 32, 0x4d, 0x71, 0x1a];
  const branch = [
    0x41, 1, 4, 0x40, 0x20, 0, 0x41, 12, 0x21, 57, 0x1a, 5, 0x20, 0, 0x41, 8, 0x21, 57, 0x1a, 0x0b,
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 4,
    0x20, 56, 0x41, 8, 0x46, 0x0d, 0, 0x20, 56, 0x41, 12, 0x46, 0x0d, 1,
    0x41, 0, 0x21, 63, 0x0c, 3, 0x0b, 1, 0x0b, 1
  ];
  const sparse = [4, 24, 44, 64, 84, 104].flatMap((pc, i) =>
    [0x20, 56, 0x41, ...(pc < 64 ? [pc] : [pc | 128, 0]), 0x46, 0x0d, i]);
  const inputs = [
    fragment(16, Uint8Array.of(...locals, ...load, ...overwrite, ...guards, 0x0b)),
    fragment(8, Uint8Array.of(...head(3), ...branch, ...end)),
    fragment(4, Uint8Array.of(...head(2), ...load, 0x0c, 0, 0x0b, ...load, ...end)),
    fragment(24, Uint8Array.of(...frame, ...labels(6), ...sparse, 0x0c, 6, ...Array(6).fill(0x0b), ...end))
  ];
  inputs[1].relocs.push({kind:'hint', offset:27, likely:false});
  const before = structuredClone(inputs);
  const coverage = createCoverage(worker);
  assert.equal(coverage.inspect(inputs), inputs);
  assert.deepEqual(coverage.snapshot().map(([, flags]) => flags), [5, 2, 8, 16]);
  assert.deepEqual(inputs, before);
});

test('invalid identity, shape or duplicate name invalidates the entire capture without logging PCs', () => {
  const valid = fragment(0x80000004);
  for (const fragments of [
    null, [], [null], [valid], [fragment(-4)], [fragment(0x100000000)], [fragment(5)],
    [{...fragment(4), entries:[]}], [{...fragment(4), entries:[8]}],
    [{...fragment(4), entries:[4, 4]}], [{...fragment(4), entries:[4, 8]}, fragment(8)],
    [{...fragment(4), code:[]}], [{...fragment(4), code:new Uint8Array()}],
    [{...fragment(4), relocs:null}], [{...fragment(4), relocs:[{offset:99}]}],
    [fragment(4), {...fragment(8), layout:2}], [fragment(4), {...fragment(8), heapBases:[120, 200]}]
  ]) {
    const {inspect, snapshot} = createCoverage(worker);
    inspect([valid]);
    assert.throws(() => inspect(fragments), {message:'Invalid region coverage input'});
    assert.throws(snapshot, /unavailable/);
    assert.throws(() => inspect([fragment(12)]), /unavailable/);
  }
});
