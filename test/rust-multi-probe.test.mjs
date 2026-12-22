// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {instrumentFragment} from './gpr-traffic/emit.js';
import {multiProbe} from './rust-regions/multi-probe.js';

const vec = a => [...(a.length < 128 ? [a.length] : [128 | a.length & 127, a.length >> 7]), ...a];
const text = s => vec([...new TextEncoder().encode(s)]);
const section = (id, bytes) => [id, ...vec(bytes)];
const moduleOf = (...sections) => new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0,...sections.flat()));
const signature = [0x60,1,0x7f,1,0x7f];

// Tiny synchronous implementation of the read/sites ABI. The second
// physical block corresponds to the first analyzer entry.
const table = [[19,1],[26,3],[35,8],[41,3],[50,4],[52,3],[54,2]];
function scanner(pairs, status = 1, second) {
  const call = name => [...text('census'), ...text(name), 0, 0];
  const rows = [...pairs,...(second ?? [])].flat().flatMap(n => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24]);
  // Two four-site fixtures can share a probe. After handing off the
  // first table copy the second one down for the next translation.
  if (second) assert.ok(pairs.length === 4 && second.length === 4);
  const code = [0, 0x41,0x80,8, 0x20,0, 0x10,0,
    ...(pairs.length ? [0x41,32, 0x41,pairs.length, 0x10,1] : []),
    ...(second ? [0x41,32,0x41,0xc0,0,0x41,32,0xfc,10,0,0] : []), 0x41,status, 0x0b];
  return moduleOf(
    section(1, [2,0x60,2,0x7f,0x7f,0,...signature]),
    section(2, [2,...call('read'),...call('sites')]),
    section(3, [1,1]), section(5, [1,0,1]),
    section(7, [2,...text('memory'),2,0,...text('multi_entry_v1'),0,2]),
    section(10, [1,...vec(code)]),
    section(11, [1,0,0x41,32,0x0b,...vec(rows)]));
}

const name = 'r00000004_f00000004';
const load = 0x80640000, add = 0x38630001;
const ops = () => Uint32Array.of(4,load,8,add);
function fragment() {
  return {entry:4, entries:[4,8], relocs:[
    {offset:36, kind:'heap', form:'const', name:'ram_base'},
    {offset:35, kind:'hint', likely:true}
  ], code:Uint8Array.of(
    9,3,0x7f,2,0x7e,1,0x7c,1,0x7f,32,0x7f,16,0x7c,3,0x7f,4,0x7b,2,0x7f,
    0x20,0,0x45,4,0x40,0x41,0,0x0f,0x0b,
    0x20,0,0x41,1,0x46,4,0x40,0x41,0x8b,0x80,0x80,0x80,0,0x0f,0x0b,
    0x20,0,0x41,2,0x46,4,0x40,0x41,22,0x0f,0x0b,
    0x41,33,0x0b)};
}

function executable(memory, code) {
  const module = moduleOf(
    section(1, [1,...signature]), section(2, [1,...text('env'),...text('ram'),2,0,1]),
    section(3, [1,0]), section(7, [1,...text('run'),0,0]), section(10, [1,...vec(code)]));
  return new WebAssembly.Instance(module, {env:{ram:memory}}).exports.run;
}

function fixture(pairs = table, status, second) {
  const memory = new WebAssembly.Memory({initial:33});
  const core = {HEAPU8:new Uint8Array(memory.buffer), _malloc:n => n <= 2 << 20 ? 1024 : 0};
  const probe = multiProbe(core, scanner(pairs, status, second), instrumentFragment);
  return {probe, memory, bins:new BigUint64Array(memory.buffer, 1024)};
}

test('executed sites preserve values, padded relocations and analyzer order across snapshots', () => {
  const {probe, memory} = fixture();
  const f = fragment(), source = ops(), lengths = [1,1];
  const marked = probe.insert(f, source, name, lengths);
  assert.deepEqual(f, fragment());
  const [heap, hint] = marked.relocs;
  assert.equal(marked.code[17], f.code[17] + 1);
  assert.ok(heap.offset > 36);
  assert.equal(heap.offset, hint.offset+1);
  assert.deepEqual(marked.code.slice(hint.offset, heap.offset+5), f.code.slice(35,41));
  const run = executable(memory, marked.code);
  assert.deepEqual(probe.report(), {mode:'hits', pass:'multi', bodies:1, blocks:2});
  source.fill(0);
  lengths.fill(0);
  f.entries.reverse();
  assert.equal(run(2), 22);
  assert.equal(probe.snapshot(), 1);
  assert.deepEqual([0,1,1,2,3].map(run), [0,11,11,22,33]);
  assert.equal(probe.snapshot(), 4);
  run(2);
  const rows = probe.results(0,64);
  assert.deepEqual(rows, [{name, entries:[4,8], lengths:[1,1], ops:[[4,load],[8,add]],
    hits:[1,2], activations:5, misses:1, early:4}]);
  rows[0].entries[0] = 0;
  assert.equal(probe.results(0,1)[0].entries[0], 4);
  assert.throws(() => probe.snapshot());
});

test('only charged indirect dispatches to the selected entry count as matches', () => {
  const frame = fragment().code.slice(0,19);
  const code = Uint8Array.of(...frame, 2,0x40, 2,0x40, 2,0x40,
    0x20,0,0x21,56, 0x20,0,0x45,0x0d,2, 0x20,56,0x41,12,0x46,0x0d,0,0x41,0,0x21,63,0x0c,2,0x0b,
    1,0x0b,1,0x0b,0x20,56,0x0b);
  const sites = pc => [[19,1],[25,pc],[48,pc === 4 ? 12 : pc+16],[50,2]];
  const {probe, memory} = fixture(sites(4), 1, sites(32));
  const f = {entry:4, entries:[4,12], code, relocs:[{kind:'hint',offset:48}]};
  const source = Uint32Array.of(4,load,8,0x4e800421,12,add,16,0x4e800020);
  const marked = probe.insert(f, source, name, [2,2]);
  const run = executable(memory, marked.code);
  assert.equal(marked.code[marked.relocs[0].offset], 1);
  const target = Uint32Array.of(32,load,36,load,40,0x7c031840,44,0x4d820020,48,add,52,0x4e800020);
  probe.insert({...f,entry:32,entries:[32,48]},target,'r00000020_f00000020',[4,2]);
  assert.equal(probe.report().blocks, 4);
  assert.equal(run(32),32);
  assert.equal(probe.snapshot(),1);
  assert.deepEqual([0,12,32,32,36,48].map(run), [0,12,32,32,36,48]);
  assert.equal(probe.snapshot(),8);
  const [caller, callee] = probe.results(0,2);
  assert.deepEqual(caller.hits,[6,1]);
  assert.deepEqual(caller.branch,{watched:32, other:2, matched:2});
  assert.equal(callee.branch, undefined);
});

test('unverified, single-entry, non-memory and scanner refusals leave the owner unchanged', () => {
  const f = fragment(), {probe} = fixture([], 0);
  const single = {...f, entries:[4]};
  assert.equal(probe.insert(single, ops(), name, [2]), single);
  assert.equal(probe.insert(f, null, name, null), f);
  assert.equal(probe.insert(f, Uint32Array.of(4,add,8,add), name, [1,1]), f);
  assert.equal(probe.insert(f, ops(), name, [1,1]), f);
  assert.throws(() => probe.report());
});

test('damaged tags, order, source lengths and relocation overlaps invalidate all evidence', () => {
  for (const pairs of [table.slice(1), table.slice(0,-1), table.toSpliced(2,1),
    table.with(1,[26,1]), table.with(1,[25,3]), table.with(1,[19,3]),
    table.with(2,[35,4]), table.with(2,[35,7]), table.with(2,[35,12]), table.with(-1,[57,2])]) {
    const {probe} = fixture(pairs);
    assert.throws(() => probe.insert(fragment(), ops(), name, [1,1]));
    assert.throws(() => probe.report());
  }
  const overlapping = fragment();
  overlapping.relocs[0].offset = 32;
  for (const [f, words, id, lens] of [
    [fragment(), ops(), name, [2,1]], [fragment(), ops(), name, [1,0]],
    [fragment(), ops(), name, [1]], [fragment(), Uint32Array.of(4,load,12,add), name, [1,1]],
    [fragment(), ops(), 'bad', [1,1]], [overlapping, ops(), name, [1,1]],
    [fragment(), Uint32Array.of(4,load,8,load,8,add), name, [2,1]]
  ]) {
    const {probe} = fixture();
    assert.throws(() => probe.insert(f, words, id, lens));
  }
  assert.throws(() => fixture(table, 0).probe.insert(fragment(), ops(), name, [1,1]));
});

test('rejects inconsistent snapshots, duplicate owners, late insertions and invalid pages', () => {
  const insert = p => p.insert(fragment(), ops(), name, [1,1]);
  for (const action of [
    p => insert(p), p => { p.report(); insert(p); }, p => p.results(0,1),
    (p, b) => { b[0] = 1n; p.snapshot(); b[0] = 0n; p.snapshot(); },
    (p, b) => { b[3] = 2n ** 53n - 1n; b[4] = 1n; p.snapshot(); },
    (p, b) => { b[4] = 2n ** 53n; p.snapshot(); },
    p => { p.snapshot(); p.snapshot(); p.results(0,65); },
    p => { p.snapshot(); p.snapshot(); p.results(1,1); }
  ]) {
    const {probe, bins} = fixture();
    insert(probe);
    assert.throws(() => action(probe, bins));
    assert.throws(() => probe.report());
  }
});

test('marked LR returns distinguish flat and nested continuation transfers and reject aliases', () => {
  const frame = fragment().code.slice(0,19);
  const caller = Uint8Array.of(...frame, 2,0x40,2,0x40,2,0x40,
    0x20,0,0x21,56,0x20,0,0x45,0x0d,2,0x20,56,0x41,12,0x46,0x0d,0,0x41,0,0x21,63,0x0c,2,0x0b,
    1,0x0b,1,0x0b,0x20,56,0x0b);
  const prefix = [...frame,1,1,1, 0x20,0,0x28,2,8,0x21,56, 0x20,0,0x28,2,12,0x21,63];
  const callee = Uint8Array.of(...prefix,
    0x20,0,0x20,56,0x36,2,0, 0x20,0,0x20,56,0x36,2,4, 0x20,0,0x20,58,0x36,2,0xf0,5,
    0x20,63,0x20,0,0x28,2,0xa0,0x91,5,0x41,0,0x47,0x71,0x0b);
  const {probe,memory} = fixture([[19,1],[25,4],[48,12],[50,2]],1,
    [[19,1],[20,32],[21,48],[prefix.length,2]]);
  probe.insert({entry:4,entries:[4,12],code:caller,relocs:[]},
    Uint32Array.of(4,load,8,0x4e800421,12,add,16,0x4e800020),name,[2,2]);
  const marked = probe.insert({entry:32,entries:[32,48],code:callee,relocs:[]},
    Uint32Array.of(32,load,36,load,40,0x7c031840,44,0x4d820020,48,add,52,0x4e800020),
    'r00000020_f00000020',[4,2]);
  const run = executable(memory,marked.code);
  const state = new Uint32Array(memory.buffer);
  probe.snapshot();
  for (const [pc,returning,depth] of [[12,1,0],[12,1,2],[12,1,0],[12,0,0],[12+16384,1,0],[0,1,0]]) {
    state[2] = pc;
    state[3] = returning;
    state[84128/4] = depth;
    assert.equal(run(0),Number(returning && depth > 0));
    assert.equal(state[0],pc);
  }
  probe.snapshot();
  const [source,target] = probe.results(0,2);
  assert.equal(target.misses,6);
  assert.deepEqual(source.returned,{flat:2,nested:1});
});
