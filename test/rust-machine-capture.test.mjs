// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';
import {parentBodies} from './rust-regions/machine-sample.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';
import {tierGroup} from './rust-regions/coverage.js';
import {machineCapture, machineRoutes} from './rust-regions/machine-capture.js';
import {copyWords} from './rust-regions/source-snapshot.js';

const entry = 0x80000040, ram = 1024, layout = 0x225b3795;
const words = [0x38630005, 0x38840007, 0x80640000, 0x4e800020];

// Deliberately collides when two words are exchanged. The capture still
// checks every observed word against memory in guest byte order.
function regionHash(read, [[start, end]]) {
  let sum = 0;
  for (let pc = start; pc < end; pc += 4) sum = (sum + read(pc)) >>> 0;
  return sum.toString(16).padStart(16, '0');
}

function fixture() {
  const heap = new SharedArrayBuffer(2048);
  const memory = new DataView(heap, ram + 64);
  words.forEach((word, i) => memory.setUint32(i * 4, word));
  const key = {compilerVersion:0x72c00025, codegenMask:0x48270000};
  const bases = [ram, 48];
  const plan = {entry, ranges:[[entry, entry + 16]]};
  plan.hash = regionHash(pc => words[(pc - entry) / 4], plan.ranges);
  const core = {
    HEAPU8:new Uint8Array(heap), _DolphinWeb_AotLayoutHash:() => layout,
    _DolphinWeb_AotRamReady:() => 1, _DolphinWeb_AotAnalysisForTest:() => 16
  };
  const group = machineCapture(core, {regionHash, copyWords, tierGroup,
    coreAotKeyParts:() => key, coreHeapBases:() => bases});
  const f = {entry, entries:[entry, entry + 8], layout, heapBases:bases.slice(),
    code:Uint8Array.of(0, 65, 1, 11), relocs:[]};
  const result = {entry, fragment:f};
  const packet = new Uint32Array(heap, 16, 8 + 2 * 5 + 6 * 12);
  packet.set([0x31414e41, packet.length, entry, key.codegenMask, layout, parseInt(plan.hash, 16), 0, 2]);
  let at = 8;
  for (const indexes of [[0, 2, 1, 3], [2, 3]]) {
    packet.set([entry + 4 * indexes[0], entry + 16, indexes.length, 0, indexes.length], at);
    at += 5;
    for (const i of indexes) {
      packet.set([entry + 4 * i, words[i], 1, i === 1 ? 1 : 0], at);
      at += 12;
    }
  }
  const capture = () => group.capture(core, plan, f);
  const accept = () => group.remember(plan, result);
  return {group, plan, key, bases, core, f, result, packet, memory, capture, accept};
}

const moduleBytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
function read(fixture) {
  const {group, f} = fixture;
  group.assembled([f], true, moduleBytes);
  assert.equal(group.names().length, 1);
  return group.bodies([0])[0];
}

test('joins original code after claim, retaining analyzer order and repeated suffixes', () => {
  const {capture, accept, result, packet, group, f} = fixture();
  capture();
  packet.fill(0); // The next translation reuses the borrowed storage.
  const other = {...f, entry:entry - 4, entries:[entry - 4], code:f.code.slice(),
    relocs:[{kind:'import', name:'read'}, {kind:'import', name:'read'}]};
  result.continuations = [other];
  accept();
  const owners = [{...f, entries:f.entries.slice()}, other];
  const bytes = Uint8Array.from({length:50001}, (_, i) => i & 255);
  const encoded = Buffer.from(bytes).toString('base64');
  assert.equal(group.assembled(owners, true, bytes), bytes);
  bytes.fill(0);
  const names = group.names();
  const first = 'r8000003c_f80000040', second = 'r8000003c_f8000003c';
  assert.deepEqual(names, [[first, 0], [second, 1]]);
  const [b, a] = group.bodies([1, 0]);
  assert.deepEqual(a, {name:first, entry, entries:f.entries, wasmBytes:4, module:encoded, index:5,
    ops:[0, 2, 1, 3, 2, 3].map(i => [entry + 4 * i, words[i]])});
  assert.deepEqual(b, {name:second, entry:other.entry, entries:other.entries, wasmBytes:4,
    module:encoded, index:6, ops:null});
  a.ops.pop();
  a.entries.reverse();
  assert.equal(group.bodies([0])[0].ops.length, 6);
  assert.deepEqual(group.bodies([0])[0].entries, f.entries);
});

test('invalid or unavailable analysis never removes the body from the ranking', () => {
  for (const change of [
    f => f.core._DolphinWeb_AotAnalysisForTest = () => 0,
    f => f.core._DolphinWeb_AotAnalysisForTest = () => 2040,
    f => f.plan.hash = null, f => f.plan.ranges.push([entry + 16, entry + 24]),
    f => ++f.key.compilerVersion, f => ++f.key.codegenMask,
    f => f.packet[1] = 203081, f => f.packet[12] = 265, f => f.packet[16] = 4096,
    f => f.packet[13] = entry - 4, f => f.packet[8] = entry + 4,
    f => ++f.packet[14], f => ++f.packet[0], f => ++f.packet[5],
    f => { f.memory.setUint32(0, words[1]); f.memory.setUint32(4, words[0]); }
  ]) {
    const f = fixture();
    change(f);
    f.capture();
    f.accept();
    assert.equal(read(f).ops, null);
  }
});

test('metadata-only requests omit the module and preserve later access to the full bytes', () => {
  const f = fixture();
  f.capture();
  f.accept();
  f.group.assembled([f.f], true, moduleBytes);
  f.group.names();
  const metadata = f.group.bodies([0], false);
  assert.ok(!Object.hasOwn(metadata[0], 'module'));
  assert.equal(metadata[0].ops.length, 6);
  const [{module, ...body}] = f.group.bodies([0], true);
  assert.equal(module, Buffer.from(moduleBytes).toString('base64'));
  assert.deepEqual(metadata, [body]);
  assert.deepEqual(f.group.bodies([0]), [{module, ...body}]);
  assert.throws(() => f.group.bodies([0], 1), /unavailable/);
});

test('requires accepted primary ownership and fresh source, code, entries and layout', () => {
  for (const change of [
    f => f.result.codeChanged = true, f => f.plan.hash = null, f => f.capture(),
    f => f.f.entries.pop(), f => f.f.code = f.f.code.slice(), f => ++f.f.code[1],
    f => f.memory.setUint32(0, 0), f => f.core._DolphinWeb_AotRamReady = () => 0,
    f => ++f.f.layout, f => f.bases[1] += 4, f => f.core.HEAPU8 = f.core.HEAPU8.slice()
  ]) {
    const f = fixture();
    f.capture();
    change(f);
    f.accept();
    assert.equal(read(f).ops, null);
  }
  const f = fixture();
  f.capture();
  assert.equal(read(f).ops, null);
});

test('direct capture keeps the verified input and measures the actual replacement', () => {
  const fixtureWithEdit = () => {
    const x = fixture();
    x.capture();
    x.accept();
    const edit = {...x.f, code:Uint8Array.of(0, 1, 65, 1, 11),
      relocs:[{kind:'import', name:'interpret'}]};
    const observe = () => x.group.assembled([edit], true, moduleBytes, [x.f]);
    return {...x, edit, observe};
  };
  const x = fixtureWithEdit();
  assert.equal(x.observe(), moduleBytes);
  x.group.names();
  assert.deepEqual(x.group.replacements(), [0]);
  const [body] = x.group.bodies([0]);
  assert.equal(body.direct, true);
  assert.equal(body.wasmBytes, 5);
  assert.equal(body.index, 5);
  assert.equal(body.ops.length, 6);
  for (const change of [
    x => ++x.f.code[0], x => x.edit.code = x.f.code, x => x.edit.entries = [entry],
    x => x.edit.heapBases = [ram + 4, 48], x => x.memory.setUint32(0, 0)
  ]) {
    const f = fixtureWithEdit();
    change(f);
    assert.throws(f.observe, /unavailable/);
  }
});

test('private helpers change the first index but private bodies follow all ordinary fragments', () => {
  const x = fixture();
  x.capture();
  x.accept();
  const cold = {code:new Uint8Array(6), relocs:[{kind:'import', name:'interpret'}]};
  const edited = {...x.f, code:Uint8Array.of(0, 0, 11), cold, relocs:[{kind:'cold', offset:2}]};
  const peer = {...x.f, entry:entry-4, entries:[entry-4], code:x.f.code.slice()};
  x.group.assembled([edited, peer], true, moduleBytes, [x.f, peer]);
  assert.equal(x.group.names().length, 2);
  const [a, b] = x.group.bodies([0, 1]);
  assert.equal(a.direct, true);
  assert.deepEqual([a.index, b.index, a.privateIndex, a.privateBytes, a.privateOwner], [5, 6, 7, 6, 0]);
  assert.equal(b.privateIndex, undefined);
});

test('a two-entry direct capture requires the complete unchanged private implementation', () => {
  const assemble = change => {
    const x = fixture();
    x.capture();
    x.accept();
    const cold = {code:x.f.code.slice(), relocs:[]};
    change(cold);
    const edit = {...x.f, code:Uint8Array.of(0, 0, 11), cold};
    x.group.assembled([edit], true, moduleBytes, [x.f], true);
    x.group.names();
    return x.group.bodies([0])[0];
  };
  const row = assemble(() => {});
  assert.equal(row.direct, true);
  assert.equal(row.privateBytes, 4);
  assert.throws(() => assemble(cold => ++cold.code[2]), /unavailable/);
  assert.throws(() => assemble(cold => cold.relocs.push({kind:'dispatch', offset:1})), /unavailable/);
});

test('ambiguous names, late assembly and invalid selections fail without exposing inputs', () => {
  const error = {message:'Machine capture unavailable'};
  const {group, f} = fixture();
  group.assembled([f], true, moduleBytes);
  assert.throws(() => group.assembled([f], true, moduleBytes), error);
  assert.throws(group.names, error);
  for (const ids of [[1], [null], [-1], ['private'], [0.5]]) {
    const x = fixture();
    read(x);
    assert.throws(() => x.group.bodies(ids), error);
  }
  const late = fixture();
  read(late);
  assert.throws(() => late.group.assembled([f], true, moduleBytes), error);
});

function parentFixture(pass) {
  const pair = pass === 'parentLive';
  const changed = new Set(pair ? [1] : pass === 'parentTriple' ? [] : [0]);
  const rows = [0,1,2].map(i => {
    const pc = entry + i*16;
    const module = pair && i ? 'pair' : 'parent';
    return {module, entry:pc, entries:[pc], name:'r80000040_f'+pc.toString(16),
      index:pair && i ? i+3 : i+4, ops:[[pc,words[i]]], wasmBytes:32,
      ...(changed.has(i) && {direct:true}),
      ...(pair && i === 1 && {privateOwner:0, privateIndex:6, privateBytes:64})};
  });
  const owners = rows.map(({entry,entries,ops}) => ({entry, entries,
    digest:createHash('sha256').update(JSON.stringify(ops)).digest('hex')}));
  const recipe = JSON.stringify({owners, scene:'E'});
  const pairs = rows.map((r,i) => [r.name,i]);
  const page = {evaluate:(_, ids) => ids ? ids.map(id => rows[id]) : pairs};
  const {module, ...info} = rows[0];
  const sampled = [{id:0,...info,ms:10,periodMs:[10]}];
  return {sampled, rows, changed, pairs,
    capture:() => parentBodies(page, pass, recipe, changed, sampled, m => m)};
}

test('parent capture retains unsampled owners separately from measured weights', async () => {
  for (const pass of ['parentTriple','parentInline','parentLive','parentFrame']) {
    const fixture = parentFixture(pass);
    const rows = await fixture.capture();
    assert.deepEqual(rows.map(r => r.digest), fixture.rows.map(r => r.module));
    assert.ok(rows.every(r => !('ms' in r) && !('periodMs' in r) && !('module' in r)));
    assert.equal(fixture.sampled.length,1);
    assert.equal(fixture.sampled[0].digest,'parent');
    assert.equal(fixture.sampled[0].ms,10);
  }
});

test('parent capture refuses ambiguous identities, owner changes and incorrect grouping', async () => {
  for (const edit of [
    f => f.pairs.push(f.pairs[0]), f => f.rows[2].ops[0][1]++,
    f => f.changed.clear(), f => f.rows[2].module = 'other',
    f => f.rows[1].privateIndex++, f => f.sampled[0].digest = 'other',
    f => f.sampled[0].wasmBytes++, f => f.rows[2].entries = []
  ]) {
    const f = parentFixture('parentLive');
    edit(f);
    await assert.rejects(f.capture, /parent/i);
  }
});

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/src/';
test('parent machine routes keep control placement and only split the live pair',
    {skip:!existsSync(pinned+'aot-optimizer.js')}, () => {
  const path = '/player/devices/', optimizer = path+'aot-optimizer.js';
  const assembler = path+'aot-region-module.js';
  const source = readFileSync(pinned+'aot-region-module.js', 'utf8');
  const routes = () => new Map(['aot-optimizer.js','aot-orchestrator.js','aot-region-module.js']
    .map(file => [path+file,pinned+file]));
  for (const pass of ['parentTriple','parentInline','parentLive','parentFrame']) {
    const transform = rustRoutes(routes(), 'machine', pass);
    const code = transform(optimizer,'');
    const mode = pass === 'parentTriple' ? 'control' : 'timing';
    assert.ok(code.includes("mode:'"+mode+"', pass:'"+pass+"'"));
    assert.ok(code.includes('blocks.rewrite(original, chain)'));
    assert.equal(transform(assembler,source) !== source, pass === 'parentLive');
  }
  for (const pass of ['parentJoint','parentOriginal'])
    assert.throws(() => rustRoutes(routes(), 'machine', pass), /parent arm/);
  assert.throws(() => rustRoutes(routes(), 'timing', 'parentTriple'), /parent arm/);
  assert.throws(() => rustRoutes(routes(), 'control', 'parentInline'), /parent arm/);
});

test('the private route refuses an unknown translation template', () => {
  const routes = new Map([['/player/devices/aot-orchestrator.js', new URL(import.meta.url)]]);
  assert.throws(() => machineRoutes(routes, '/player/devices/aot-optimizer.js', ['', '']), /hook/);
});

test('counter-only observation consumes the same verified snapshot and fails closed on error', () => {
  const f = fixture();
  f.capture();
  f.accept();
  const seen = [];
  const observe = () => f.group.observe([f.f], (fragment, ops, name, lengths) => {
    seen.push([ops, name, lengths]);
    return fragment;
  });
  f.packet.fill(0);
  assert.equal(observe()[0], f.f);
  assert.equal(observe()[0], f.f);
  assert.equal(seen[0][0].length, 12);
  assert.equal(seen[1][0], null);
  assert.deepEqual(seen[0][2], [4, 2]);
  assert.equal(seen[1][2], undefined);
  assert.equal(seen[0][1], tierGroup([f.f]).bodies[0][0]);
  f.group.seal();
  assert.throws(observe, /unavailable/);
  const x = fixture();
  assert.throws(() => x.group.observe([x.f], () => { throw Error('private'); }), /unavailable/);
  assert.throws(x.group.seal, /unavailable/);
});

test('placement binds original analyzer order to the final group for samples and counters', async () => {
  for (const batch of [false,true]) for (const counters of [false,true]) {
    const x = fixture();
    x.capture();
    x.accept();
    const peer = {...x.f,entry:entry-4,entries:[entry-4],code:x.f.code.slice()};
    const original = [{...x.f,entries:x.f.entries.slice()},peer];
    const short = {...original[0],code:Uint8Array.of(0,11),relocs:[]};
    const final = batch ? [short,peer] : original;
    const names = tierGroup(final).bodies;
    let lowers = 0;
    const study = batch ? {lower(owners) {
      ++lowers;
      assert.equal(owners[0], original[0]);
      return final;
    }} : {};
    const seen = [];
    const probe = counters ? {group(fragments,source) {
      assert.equal(fragments,final);
      assert.equal(source,original);
      return (f,ops,name,lengths) => {
        seen.push({f,ops,name,lengths});
        return {...f,code:Uint8Array.of(0,1,1,1,11)};
      };
    }} : undefined;
    let input;
    const result = await x.group.placement(original,true,study,batch,async fragments => {
      input = fragments;
      return moduleBytes;
    },probe);
    assert.equal(result,moduleBytes);
    assert.equal(lowers,Number(batch));
    if (counters) {
      x.group.seal();
      assert.deepEqual(seen.map(s => s.name),names.map(([name]) => name));
      assert.equal(seen[0].f,final[0]);
      assert.equal(seen[0].ops.length,12);
      assert.deepEqual(seen[0].lengths,[4,2]);
      assert.equal(seen[1].ops,null);
      assert.deepEqual(input.map(f => f.code.length),[5,5]);
    } else {
      assert.equal(input,final);
      x.group.names();
      assert.deepEqual(x.group.replacements(),[]);
      const bodies = x.group.bodies([0,1]);
      assert.deepEqual(bodies.map(b => [b.name,b.wasmBytes]),names);
      assert.equal(bodies[0].ops.length,6);
      assert.ok(bodies.every(b => !Object.hasOwn(b,'direct')));
      assert.equal(bodies[1].ops,null);
    }
  }
});

test('failed placement assembly or changed owner identity poisons the diagnostic', async () => {
  const bytes = () => moduleBytes;
  for (const [study,batch = true,assemble = bytes] of [
    [{}],[{lower:owners => owners},false],[{lower:owners => owners.reverse()}],
    [{lower:owners => owners.slice(1)}],[{},false,async () => { throw Error('private'); }],
    ...[{entries:[entry]}, {layout:1}, {heapBases:[ram,48]}, {entry:entry+4}, {cold:{}}].map(patch =>
      [{lower:([f,g]) => [{...f,code:f.code.slice(),relocs:[],...patch},g]}])
  ]) {
    const {group,f} = fixture();
    const peer = {...f,entry:entry-4,entries:[entry-4],code:f.code.slice()};
    await assert.rejects(group.placement([f,peer],true,study,batch,assemble),{message:'Machine capture unavailable'});
    assert.throws(group.seal,/unavailable/);
  }
});
