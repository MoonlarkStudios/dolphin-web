// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {classifier, sourceCoverage} from './source-coverage.js';
import {sourcePath} from './routes.mjs';

const worker = new WebAssembly.Module(readFileSync(new URL('../../' + sourcePath, import.meta.url)));
const entry = 0x8000_0000;
const direct = Uint32Array.of(0x3863_0001, 0x4182_000c, 0x3863_ffff, 0x4800_0010);

test('single-register classifier excludes Rc, OE, memory and control flow without imports', () => {
  const {integer_op_v1: decode} = new WebAssembly.Instance(worker, {
    source:{read() { assert.fail('unexpected range read'); }}
  }).exports;
  for (const w of [direct[0], 0x7c63_2214]) assert.equal(decode(w), 1);
  for (const w of [0x7c63_2215, 0x7c63_2614, 0x8063_0004, direct[1], 0x4e80_0020])
    assert.equal(decode(w), 0);
});

test('source classifier reads private numeric copies and never publishes a fragment', () => {
  assert.deepEqual(WebAssembly.Module.imports(worker), [{module:'source', name:'read', kind:'function'}]);
  const inspect = classifier(worker);
  const input = direct.slice();
  assert.equal(inspect(entry, input), 1);
  assert.deepEqual(input, direct);
  input[2] = 0x8063_0004;
  assert.equal(inspect(entry, input), 5);
  assert.equal(inspect(entry, new Uint32Array(4096).fill(0x4e80_0020)), 3);
  for (const pc of [-1, 3, 0xffff_fffc, 2 ** 32]) assert.throws(() => inspect(pc, direct));
  for (const bad of [[], new Uint8Array(4), new Uint32Array(), new Uint32Array(4097)])
    assert.throws(() => inspect(entry, bad));
  assert.equal(inspect(entry, direct), 1);
});

function fixture() {
  const core = {
    HEAPU8:new Uint8Array(new SharedArrayBuffer(4096)),
    _malloc:() => 16, _free() {}, _DolphinWeb_AotRamReady:() => 1,
    _DolphinWeb_AotLayoutHash:() => 12,
    _DolphinWeb_JitStateLayout(p) {
      new Uint32Array(this.HEAPU8.buffer, p, 4).set([0, 4, 752, 1]);
    }
  };
  const hash = '1000000000000000';
  const view = new DataView(core.HEAPU8.buffer, 256);
  direct.forEach((v, i) => view.setUint32(i * 4, v));
  const api = {
    coreAotKeyParts:() => ({compilerVersion:0x72800025, codegenMask:1}),
    coreHeapBases:() => [256, 1024],
    regionHash:read => direct.every((word, i) => read(entry + i * 4) === word) ? hash : null
  };
  const plan = {entry, ranges:[[entry, entry + 16]], hash};
  const fragment = {entry, entries:[entry, entry + 8], code:Uint8Array.of(1), relocs:[],
    layout:12, heapBases:[256, 1024]};
  const probe = sourceCoverage(core, api, worker);
  probe.remember(plan, {entry, fragment});
  return {probe, fragment};
}

test('claim clones preserve source association and leave installed bytes and entries untouched', () => {
  const {probe, fragment} = fixture();
  const group = [{...fragment}, {...fragment, entry:entry + 16, entries:[entry + 16], code:fragment.code.slice()}];
  const before = structuredClone(group);
  assert.equal(probe.inspect(group), group);
  assert.deepEqual(group, before);
  const {counts, groups, entries, directGroups, identity} = probe.report();
  assert.deepEqual([groups, entries, directGroups], [1, 3, 1]);
  assert.deepEqual(counts, [1, 1, ...Array(13).fill(0)]);
  assert.deepEqual(Object.keys(identity).sort(), ['codegenMask', 'compilerVersion', 'layout', 'stateLayout']);
  assert.deepEqual(probe.snapshot().map(([, bin]) => bin), [1, 0]);
  assert.throws(() => probe.inspect(group));
  assert.throws(probe.snapshot);
});

test('an ambiguous group permanently invalidates the source diagnostic', () => {
  const {probe, fragment} = fixture();
  probe.inspect([fragment]);
  assert.throws(() => probe.inspect([fragment]));
  assert.throws(probe.report);
  assert.throws(probe.snapshot);
});
