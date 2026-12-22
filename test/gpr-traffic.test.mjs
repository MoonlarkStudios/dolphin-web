// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {checkTraffic, trafficReport} from './gpr-traffic/metrics.mjs';
import {observePlan} from './gpr-traffic/plan.mjs';
import {instrumentFragment, readSites} from './gpr-traffic/emit.js';
import {trafficRoutes} from './gpr-traffic/routes.mjs';
import {fixture} from './build-fixture.mjs';

function traffic() {
  return {
    entries:[{count:8, loads:30, firstWrite:12, proven:8}, {count:4, loads:10, firstWrite:4, proven:2}],
    edges:[{count:4, dirty:9, reloads:4, overwritten:2}, {count:5, dirty:14, reloads:8, overwritten:4}]
  };
}

test('traffic reports use all prologue loads as denominator and expose no timing estimates', () => {
  // A memory edge can reach a non-memory prologue. Its opportunity counts
  // may exceed those of the memory prologues alone.
  const raw = traffic();
  assert.deepEqual(trafficReport(raw, 4), {
    entries:{count:12, loads:40, firstWrite:16, proven:10},
    edges:{count:9, dirty:23, reloads:12, overwritten:6},
    loadsPerField:10, firstWritePercent:40, provenPercent:25, reloadPercent:30,
    memoryReloadPercent:20, overwrittenPerField:1.5, byMemory:traffic()
  });
  for (const fields of [0, -1, 1.5, Infinity])
    assert.throws(() => trafficReport(raw, fields), /field count/);
  for (const row of raw.entries) row.loads = row.firstWrite = row.proven = 0;
  for (const row of raw.edges) row.reloads = row.overwritten = 0;
  assert.throws(() => trafficReport(raw, 4), /loads/);
});

test('both traffic classes require complete, safe, bounded rows and totals', () => {
  for (const raw of [null, {}, {...traffic(), extra:1}])
    assert.throws(() => checkTraffic(raw), /Missing GPR/);
  for (const key of ['entries', 'edges']) {
    const [a, b] = traffic()[key];
    for (const rows of [null, {}, [a], [a,b,a], [null,b], [a,{}], [a,{...b, extra:1}]])
      assert.throws(() => checkTraffic({...traffic(), [key]:rows}), /Invalid GPR/);
    for (const name of Object.keys(a)) {
      for (const value of [-1, 0.5, NaN, '1', 2 ** 53])
        assert.throws(() => checkTraffic({...traffic(), [key]:[{...a, [name]:value},b]}), /Invalid GPR/);
    }
    const overflow = [{...a, count:Number.MAX_SAFE_INTEGER}, b];
    assert.throws(() => checkTraffic({...traffic(), [key]:overflow}), /overflow/);
  }
  const limits = {
    entries:[{proven:13}, {firstWrite:31}, {loads:257}],
    edges:[{dirty:5}, {dirty:129}]
  };
  for (const [key, changes] of Object.entries(limits)) {
    for (const patch of changes) {
      const raw = traffic();
      Object.assign(raw[key][0], patch);
      assert.throws(() => checkTraffic(raw), /Invalid GPR/);
    }
  }
});

test('fallthroughs conserve entries and disjoint input and overwritten register counts', () => {
  const raw = traffic();
  for (const change of [{count:3}, {proven:1}, {firstWrite:27}]) {
    const impossible = traffic();
    Object.assign(impossible.entries[0], change);
    // Keep global totals valid. A plain edge still needs a plain successor.
    impossible.entries[1] = {count:12, loads:20, firstWrite:6, proven:6};
    assert.throws(() => checkTraffic(impossible), /Inconsistent GPR/);
  }
  // Exactly the remaining count, input loads and proven writes after edge class zero.
  raw.edges[1] = {count:8, dirty:29, reloads:20, overwritten:8};
  assert.equal(checkTraffic(raw).edges.count, 12);
  for (const key of ['count','reloads','overwritten']) {
    const invalid = structuredClone(raw);
    ++invalid.edges[1][key];
    assert.throws(() => checkTraffic(invalid), /Inconsistent GPR/);
  }
  for (const row of [...raw.entries, ...raw.edges])
    for (const key of Object.keys(row)) row[key] = 0;
  assert.throws(() => checkTraffic(raw), /Inconsistent GPR/);
});

test('counter insertion preserves the planned body and increments only the followed branch past 32 bits', () => {
  const memory = new WebAssembly.Memory({initial:1});
  const heap = new Uint8Array(memory.buffer);
  const table = new Uint32Array(memory.buffer, 32, 7);
  const bins = new BigUint64Array(memory.buffer, 1024, 3);
  table.set([2, 1, 1024, 0, 5, 1032, 1]);
  const core = {HEAPU8:heap, _DolphinGuestGprSites:() => 32};
  const sites = readSites(core);
  table.fill(0); // The translator reuses this storage for the next fragment.
  const code = Uint8Array.of(0, 2, 0x40, 0x20, 0, 0x0d, 0, 0x0b, 0x0b);
  const relocs = [{kind:'hint', offset:5}];
  const body = instrumentFragment({sites, code, relocs});
  assert.equal(body.code[body.relocs[0].offset], 0x0d);
  assert.deepEqual([...code], [0, 2, 0x40, 0x20, 0, 0x0d, 0, 0x0b, 0x0b]);
  assert.equal(relocs[0].offset, 5);
  const bytes = Uint8Array.from([
    0,97,115,109,1,0,0,0,
    1,5,1,0x60,1,0x7f,0,
    2,8,1,1,109,1,109,2,0,1,
    3,2,1,0, 7,5,1,1,102,0,0,
    10,body.code.length+2,1,body.code.length,...body.code
  ]);
  const {f} = new WebAssembly.Instance(new WebAssembly.Module(bytes), {m:{m:memory}}).exports;
  bins[1] = 0xffffffffn;
  f(0);
  assert.deepEqual([...bins], [1n,0xffffffffn,0n]);
  f(1);
  assert.deepEqual([...bins], [2n,0x100000000n,0n]);
  for (const offset of [1, 4, 9])
    assert.throws(() => instrumentFragment({sites:[sites[0], {...sites[1], offset}], code, relocs}), /point/);
  for (const words of [[0], [129], [1, 1, 0, 0], [1, 1, 21, 0], [1, 1, 65536, 0], [1, 1, 1024, 2]]) {
    table.set(words);
    assert.throws(() => readSites(core), /GPR/);
  }
});

test('the server instruments only final assembly and rejects missing or ambiguous hooks', t => {
  const root = fixture(t);
  const planner = '/player/devices/aot-orchestrator.js';
  const optimizer = '/player/devices/aot-optimizer.js';
  const routes = new Map([[planner, join(root, 'planner.js')], [optimizer, join(root, 'optimizer.js')]]);
  const translate = 'fragment: { entry, entries, code: m.HEAPU8.slice(at, end) }';
  const assemble = 'await this.assemble(fragments)';
  writeFileSync(routes.get(planner), translate);
  writeFileSync(routes.get(optimizer), assemble);
  const serve = trafficRoutes(routes);
  assert.match(serve(planner), /sites: readSites\(m\)/);
  assert.match(serve(optimizer), /this\.assemble\(fragments\.map\(instrumentFragment\)\)/);
  assert.equal(serve('/player/region-queue.js', 'unchanged'), 'unchanged');
  for (const [name, original] of [[planner, translate], [optimizer, assemble]]) {
    for (const invalid of ['moved', original + original]) {
      writeFileSync(routes.get(name), invalid);
      assert.throws(() => trafficRoutes(routes), /hook/);
    }
    writeFileSync(routes.get(name), original);
  }
});

// Two entry PCs, one source range, one member triple in queue order.
const a = [0x80001000, 0x80001008, 0x80001000, 0x80001010, 1, 0x11223344, 0x55667788];
const b = a.with(6, 0x99aabbcc);

function observe() {
  const heap = new Uint8Array(new SharedArrayBuffer(1024));
  function submit(...args) {
    assert.equal(this, core);
    heap.fill(0xff); // The caller can free and immediately reuse the queue allocation.
    return args;
  }
  const core = {HEAPU8:heap, _DolphinWeb_AotQueueRegion:submit};
  const window = {EJS_emulator:{Module:core}};
  runInNewContext('(' + observePlan + ')()', {window, crypto:webcrypto});
  return {core, heap, submit, read:window.readRegionPlan};
}

async function fingerprint(regions, shift = 0, size = 8) {
  const {core, heap, submit, read} = observe();
  const ptr = 16 + shift;
  for (const words of regions) {
    const body = ptr + words.length * 4;
    new Uint32Array(heap.buffer, ptr, words.length).set(words);
    heap.fill(size, body, body + size);
    const args = [body, size, ptr, 2, ptr + 8, 1, ptr + 16, 1, 42, 128 + shift, 256 + shift];
    assert.deepEqual(core._DolphinWeb_AotQueueRegion(...args), args);
  }
  const result = await read(regions.length);
  assert.equal(core._DolphinWeb_AotQueueRegion, submit);
  return result;
}

test('ordered plan snapshots survive ABA buffer reuse and exclude code, sizes and heap bases', async () => {
  const expected = createHash('sha256');
  for (const words of [a,b,a]) {
    const record = Uint32Array.of(2, 1, 1, ...words);
    expected.update(createHash('sha256').update(record).digest());
  }
  const plan = await fingerprint([a,b,a]);
  assert.equal(plan, expected.digest('hex'));
  assert.equal(await fingerprint([a,b,a], 64, 21), plan);
  assert.notEqual(await fingerprint([a,a,b]), plan);
  for (const changed of [b.with(1, 0x80001004), b.with(3, 0x80001014), b.with(5, 0), a])
    assert.notEqual(await fingerprint([a,changed,a]), plan);
});

test('a malformed queue layout or incomplete plan fails and releases the original submitter', async () => {
  for (const [spans, hashes] of [[28, 32], [24, 36]]) {
    const {core, heap, submit, read} = observe();
    assert.throws(() => core._DolphinWeb_AotQueueRegion(44, 8, 16, 2, spans, 1, hashes, 1), /layout/);
    assert.equal(heap[0], 0);
    await assert.rejects(read(0), /Incomplete region plan/);
    assert.equal(core._DolphinWeb_AotQueueRegion, submit);
  }
  const {core, submit, read} = observe();
  core._DolphinWeb_AotQueueRegion(44, 8, 16, 2, 24, 1, 32, 1);
  await assert.rejects(read(2), /Incomplete region plan/);
  assert.equal(core._DolphinWeb_AotQueueRegion, submit);
});
