// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {checkPublications, pinnedBatch} from './batch-oracle.mjs';
import {BatchPipeline, RegionPipeline} from './pipeline.js';

const file = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const worker = new WebAssembly.Module(readFileSync(file));
const registers = () => ({code:Uint8Array.of(1, 9, 0x7f,
  0x20, 0, 0x28, 2, 20, 0x21, 8, 0x41, 1, 0x21, 8,
  0x20, 0, 0x20, 8, 0x41, 1, 0x6a, 0x21, 9, 0x1a, 0x0b), relocs:[]});

function constant(n) {
  const bytes = [0x41];
  while (n < -64 || n > 63) {
    bytes.push((n & 127) | 128);
    n >>= 7;
  }
  return [...bytes, n & 127];
}

// Six sparse comparisons, a self-edge in body zero and a padded second
// body. Repeat adds five bytes. Tables can then compact the dispatch.
function sparse(length, count = 3, blockRepeat = false) {
  const entries = [0, 4, 8, 12, 16, 96].map(n => (0x80000000 + n) >>> 0);
  const head = [
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f,
    0x20, 0, 0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b,
    0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20, 0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
    2, 0x40, 3, 0x40, 2, 0x40, ...entries.flatMap(() => [2, 0x40]),
    ...entries.flatMap((pc, i) => [0x20, 56, ...constant(pc | 0), 0x46, 0x0d, i]), 0x0c, 6, 0x0b
  ];
  const body = [0x20, 0, ...constant(entries[0] | 0), 0x21, 57, 0x1a,
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c,
    0x0d, 7, 0x41, 0, 0x21, 63, 0x0c, 6];
  const tail = [...Array(7).fill(0x0b), 0x41, 0, 0x0b];
  const code = new Uint8Array(length).fill(1);
  code.set([...head, ...body, 0x0b]);
  code.set(tail, length - tail.length);
  const budget = head.length + body.length - 8;
  const relocs = Array.from({length:count}, (_, id) =>
    ({kind:'hint', offset:id === 1 ? 27 : budget, likely:id === 0, id}));
  // A relocated NPC immediate rejects repeat during retargeting, after it
  // has written tentative output. Tables must still see the original body.
  if (blockRepeat) relocs.push({kind:'heap', name:'ram_base', form:'const', offset:head.length + 3});
  return {code, relocs, entries, entry:entries[0], heapBases:[144, 168], layout:33};
}

test('batch preserves standalone publications, ownership and cumulative totals across tiers', () => {
  const probes = [], expected = [];
  const record = log => (fragment, at, pass) => {
    log.push({at, pass});
    return fragment;
  };
  const reference = new RegionPipeline(worker, record(expected));
  const batch = new BatchPipeline(worker, record(probes));
  const compare = pinnedBatch(record);
  const saved = [];
  for (const [source, mask] of [
    [registers(), 2],
    [{code:Uint8Array.of(0, 0xff, 0x0b), relocs:[]}, 0],
    [sparse(4096), 0b11000], [sparse(32768), 0b11000],
    [sparse(512, 257), 0b11000], [sparse(512, 2049), 0b11000],
    [sparse(512, 3, true), 0b10000],
    [sparse(262139), 0b11000], [sparse(262144, 16384), 0b01000],
    [sparse(262145), 0], [sparse(512, 16385), 0],
    [{code:new Uint8Array(), relocs:[]}, 0],
    [{...registers(), relocs:[{offset:4}]}, 0],
    [registers(), 2]
  ]) {
    const original = structuredClone(source);
    const standalone = checkPublications(worker, source, mask);
    const previous = reference.lower(source);
    const candidate = batch.lower(source);
    compare?.(source, candidate, probes, batch);
    assert.deepEqual(previous, standalone);
    assert.deepEqual(candidate, previous);
    assert.equal(candidate !== source, mask !== 0);
    assert.deepEqual(source, original);
    assert.equal(probes.length, Number(mask !== 0));
    assert.deepEqual(probes.splice(0), expected.splice(0));
    assert.deepEqual(batch.report(), reference.report());
    if (mask) saved.push([candidate, structuredClone(candidate)]);
  }
  for (const [candidate, copy] of saved) assert.deepEqual(candidate, copy);
  const report = batch.report();
  report.changed = report.stages[1].foldedAdds = -1;
  assert.deepEqual(batch.report(), reference.report());
});

test('batch rejects sizes outside the ABI without touching either import', () => {
  const {batch_v1:batch} = new WebAssembly.Instance(worker, {region:{
    read:() => assert.fail('unexpected read'), publish:() => assert.fail('unexpected publication')
  }}).exports;
  for (const [bytes, sites] of [[0, 0], [262145, 0], [-1, 0], [1, 16385], [1, -1]])
    assert.equal(batch(bytes, sites), 0);
});

test('batch replaces only the final result and retires on failed instrumentation or invalid input', () => {
  const source = sparse(512);
  const replacement = {code:Uint8Array.of(0, 0x0b), relocs:[]};
  let size, calls = 0;
  const batch = new BatchPipeline(worker, (fragment, offset, pass) => {
    assert.equal(pass, 'tables');
    assert.equal(fragment.code[offset], 0x0e);
    assert.throws(() => batch.report(), /unavailable/);
    assert.throws(() => batch.lower(source), /unavailable/);
    ++calls;
    size = fragment.code.length;
    return replacement;
  });
  assert.equal(batch.lower(source), replacement);
  assert.equal(calls, 1);
  assert.equal(batch.report().outputBytes, size);
  assert.equal(batch.lower(replacement), replacement);
  assert.equal(calls, 1);
  const failed = new BatchPipeline(worker, () => { throw Error('counter failure'); });
  assert.throws(() => failed.lower(source), /counter failure/);
  assert.throws(() => failed.report(), /unavailable/);
  assert.throws(() => failed.lower(replacement), /unavailable/);
  const invalid = new BatchPipeline(worker);
  assert.throws(() => invalid.lower({...source, relocs:[{offset:source.code.length}]}), /relocation/);
  assert.throws(() => invalid.report(), /unavailable/);
});

// A small Wasm worker with a scripted sequence of imports and return mask.
// Keep each section below 128 bytes so its length needs only one byte.
function fixture(mask, ...ops) {
  const section = (id, ...bytes) => {
    assert.ok(bytes.length < 128);
    return [id, bytes.length, ...bytes];
  };
  const name = text => [text.length, ...Buffer.from(text)];
  const type = (args, results) => [0x60, args, ...Array(args).fill(0x7f), results, ...Array(results).fill(0x7f)];
  const fn = [0, ...ops.flat(), ...constant(mask), 0x0b];
  return new WebAssembly.Module(Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, 3, ...type(2, 0), ...type(14, 0), ...type(2, 1)),
    ...section(2, 2, ...name('region'), ...name('read'), 0, 0, ...name('region'), ...name('publish'), 0, 1),
    ...section(3, 1, 2), ...section(5, 1, 0, 5),
    ...section(7, 2, ...name('memory'), 2, 0, ...name('batch_v1'), 0, 2),
    ...section(10, 1, fn.length, ...fn)
  ));
}
const call = (index, ...args) => [...args.flatMap(constant), 0x10, index];
const read = call(0, 8, 64);
const publish = (length, {loads = 0, guards = 0, words = 0, ptr = 8} = {}) =>
  call(1, ptr, length, 64, loads, 0, 5, 0, guards, 0, 0, 0, 0, words, 0);
const guard = publish(36, {guards:1});
const load = publish(29, {loads:1});
const move = offset => [...constant(64), ...constant(offset), 0x36, 2, 0];
const fragment = () => {
  const code = new Uint8Array(40).fill(1);
  code[5] = 0x20;
  return {code, relocs:[{offset:17}]};
};

test('batch snapshots the last publication before the worker can reuse its buffers', () => {
  const erase = [...constant(13), ...constant(0), 0x3a, 0, 0];
  const module = fixture(3, read, move(14), guard, move(10), load, move(0), erase);
  const result = new BatchPipeline(module).lower(fragment());
  assert.equal(result.code[5], 0x20);
  assert.deepEqual(result.relocs, [{offset:10}]);
});

test('repeat may grow past 256 KiB but a later table publication cannot consume that body', () => {
  const code = new Uint8Array(262144);
  code.set([0x0d, 0, 0x0b, 0x0e], 5);
  const source = {code, relocs:[]};
  const repeat = call(1, 8, 262149, 64, 0, 0, 5, 0, 0, 0, 0, 1, 0, 0, 0);
  const table = call(1, 8, 262143, 64, 0, 0, 8, 0, 0, 6, 0, 0, 0, 0, 0);
  const valid = new BatchPipeline(fixture(8, read, repeat));
  assert.equal(valid.lower(source).code.length, 262149);
  const invalid = new BatchPipeline(fixture(24, read, repeat, table));
  assert.throws(() => invalid.lower(source), /Oversized input/);
  assert.throws(() => invalid.report(), /unavailable/);
});

test('batch validates the entire transaction before delivering a probe', () => {
  for (const [reason, mask, ...ops] of [
    [/status/, 0], [/status/, 32, read], [/status/, 1, read], [/status/, 0, read, guard],
    [/status/, 1, read, guard, load], [/status/, 7, read, guard, load],
    [/read/, 0, read, read], [/publication/, 1, guard],
    [/stage/, 0, read, publish(36)], [/stage/, 0, read, publish(36, {words:1})],
    [/stage/, 1, read, guard, publish(35, {guards:1})],
    [/stage/, 3, read, load, publish(27, {guards:1})],
    [/result/, 1, read, publish(30, {guards:1, loads:1})],
    [/result/, 3, read, guard, publish(29, {ptr:9, loads:1})],
    [/result/, 3, read, guard, publish(33, {loads:1})],
    // Each site is left of its original position, but the second shrink
    // moves it right of the previous publication.
    [/relocation/, 3, read, move(14), guard, move(16), load],
    [/unreachable/, 1, read, guard, [0x00]]
  ]) {
    const batch = new BatchPipeline(fixture(mask, ...ops), () => assert.fail('premature probe'));
    assert.throws(() => batch.lower(fragment()), reason);
    assert.throws(() => batch.report(), /unavailable/);
    assert.throws(() => batch.lower(fragment()), /unavailable/);
  }
});
