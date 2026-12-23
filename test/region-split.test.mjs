// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {browserDirectory, browserProbeNames, browserVariants} from '../scripts/browser-engine.mjs';
import {options} from './endurance.mjs';
import {functionTrial} from './region-function-trial.mjs';
import {physicalBodies, readSplit, splitTranslator} from './region-split/translator.mjs';
import {splitWorker} from './region-split/worker.mjs';

test('the split oracle has its own build and cannot be selected for timed direct gameplay', () => {
  assert.deepEqual(browserProbeNames(['region-split']), ['region-split']);
  assert.equal(browserVariants.has('region-split'), false);
  assert.notEqual(browserDirectory(true, 'region-split'), browserDirectory(true, 'region-continue'));
  assert.throws(() => browserDirectory(false, 'region-split'), /variant/);
});

test('probe worker selection is explicit including the zero-byte control', () => {
  const env = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'bundle'};
  assert.equal(options(env).split, false);
  const probe = {...env, ENDURANCE_SPLIT_BYTES:'0'};
  assert.equal(options(probe).split, true);
  assert.equal(options(probe).functionBytes, 0);
  assert.equal(options({...probe, ENDURANCE_SPLIT_BYTES:'24000'}).functionBytes, 24000);
  assert.throws(() => options({...env, ENDURANCE_SPLIT_BYTES:'96001'}), /SPLIT_BYTES/);
  assert.throws(() => options({...probe, ENDURANCE_FUNCTION_BYTES:'0'}), /one function/);
  assert.throws(() => options({...probe, ENDURANCE_RESTORE_PROFILE:'1', ENDURANCE_AUDIO_TRACE:'fields',
    ENDURANCE_RESTORE_REGIONS:'1'}), /normal region dispatch/);
  assert.equal(splitTranslator('unchanged', 0), 'unchanged');
  assert.throws(() => splitTranslator('unexpected', 1), /translator source/);
});

function packet() {
  // One logical record and two pieces. Non-word-aligned body lengths
  // exercise record padding. The second piece has one relocation.
  const buffer = new Uint32Array([
    0,4,3,2,0,99, 4,8, 0,
    2,20,
    0,4,1,1,0,99, 4, 0,
    0,8,5,1,1,99, 8, 0,4,1, 0,0
  ]);
  const heap = new Uint8Array(buffer.buffer);
  const read = ptr => {
    const at = ptr / 4;
    const [status, entry, length, n, count, layout] = buffer.subarray(at, at + 6);
    if (status) return {reason:'hash-mismatch'};
    return {fragment:{entry, layout, entries:[...buffer.subarray(at + 6, at + 6 + n)],
      code:new Uint8Array(length), relocs:Array(count)}};
  };
  return {buffer, decode:() => readSplit(heap, 0, read)};
}

test('split records preserve failures, layout and the ordered logical entries', () => {
  const record = packet();
  const {fragment} = record.decode();
  assert.deepEqual(fragment.pieces.map(p => p.entries), [[4],[8]]);
  assert.deepEqual(fragment.entries, [4,8]);
  record.buffer.set([0,0], 9);
  assert.equal(record.decode().fragment.pieces, undefined);
  record.buffer[0] = 1;
  assert.deepEqual(record.decode(), {reason:'hash-mismatch'});
});

test('the split worker consumes its own trailer with either translator wrapper', async () => {
  const path = '/data/cores/dolphin-webgpu/regions.js';
  const routes = new Map([[path, new URL('../browser/regions.js', import.meta.url)]]);
  const source = functionTrial(routes, 0).transform(path).toString();
  const body = '{ entry, fragment: { entry, entries, code:new Uint8Array(codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
  for (const wrapped of [false, true]) {
    const result = wrapped ? `const result = ${body}
  m.dolphinCaptureDirect?.(m, f, result.fragment, at + 4 * Math.ceil(codeLength / 4));
  return result;` : 'return ' + body;
    const translator = `export function translate(m, f, mask, r, maxBlocks, hashLo, hashHi) {
  let p;
  const ranges = f.ranges;
  p = m._DolphinWeb_AotTranslate(f.entry >>> 0, mask >>> 0, r, ranges.length, maxBlocks, hashLo >>> 0, hashHi >>> 0);
  const [status, entry, codeLength, entryCount, relocCount, layout] = new Uint32Array(m.HEAPU8.buffer, p, 6);
  const entries = Array.from(new Uint32Array(m.HEAPU8.buffer, p + 24, entryCount));
  const relocs = Array(relocCount), heapBases = null;
  ${result}
}`;
    const trial = splitWorker(routes, source, 123, undefined,
      (_, encoding) => encoding === 'utf8' ? translator : Buffer.from([1]));
    assert.ok(trial.source.includes('assemble:claimed => assembler.assemble(expand(claimed, splits))'));
    assert.ok(trial.source.includes('loadCompiler = undefined; createStore = undefined;'));
    const {translate} = await import('data:text/javascript;base64,' + trial.translator.toString('base64'));
    const m = {
      HEAPU8:new Uint8Array(packet().buffer.buffer),
      _DolphinWeb_AotTranslateSplitForTest(...args) {
        assert.equal(args.at(-1), 123);
        return 0;
      },
      dolphinCaptureDirect() { assert.fail('Unexpected PPR1 read'); }
    };
    const {fragment} = translate(m, {entry:4, ranges:[[4,12]]});
    assert.deepEqual(fragment.pieces.map(p => p.entries), [[4], [8]]);
  }
});

test('reject malformed packet lengths, changed layout and duplicated or missing entries', () => {
  for (const [word, value] of [[9,1],[9,3],[10,0],[10,19],[10,21],[13,0],[15,0xffffffff],
    [16,100],[17,8],[19,1],[20,4],[22,0],[25,4]]) {
    const {buffer, decode} = packet();
    buffer[word] = value;
    assert.throws(decode, /region|entry/);
  }
});

test('resolve ownership before expanding and keep a trimmed logical body intact', () => {
  const pieces = [{entries:[4]}, {entries:[8,12]}];
  const full = {entries:[4,8,12], pieces};
  const trimmed = {...full, entries:[4,8]};
  const adjacent = {entries:[16]};
  const stats = {logical:0, physical:0, expanded:0, trimmed:0, largestModule:0};
  assert.deepEqual(physicalBodies([full, adjacent], stats), [...pieces, adjacent]);
  assert.deepEqual(physicalBodies([trimmed], stats), [{entries:[4,8]}]);
  assert.deepEqual(physicalBodies([full], undefined, () => false), [{entries:[4,8,12]}]);
  assert.equal(full.pieces, pieces);
  assert.deepEqual(stats, {logical:3, physical:4, expanded:1, trimmed:1, largestModule:3});
});
