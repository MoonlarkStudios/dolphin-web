// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {Worker} from 'node:worker_threads';
import {core, digest, requiredRuntime, verifyPackage, version} from '../scripts/player-package.mjs';
import {attachQualification} from '../scripts/qualification/adapter.js';
import {attachAssembly} from '../scripts/qualification/assembly.js';
import {checkWorker} from '../scripts/qualification/package.mjs';
import {extra, instrument, planner, snapshot, worker} from '../scripts/qualification/snapshot.mjs';
import {BatchPipeline, stages} from './rust-regions/pipeline.js';

const source = readFileSync(new URL('../browser/regions.js', import.meta.url));
const empty = Buffer.from('0061736d01000000', 'hex');
const hash = digest(empty);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dolphin-qualification-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const assets = new Map(requiredRuntime.map(name => [name, Buffer.from(name)]));
  assets.set(planner, source);
  assets.set('licenses/example.txt', Buffer.from('notice'));
  assets.set('sources.json', Buffer.from('{}'));
  const additions = new Map([[worker, empty]]);
  for (const name of ['adapter.js', 'pipeline.js', 'lower.js', 'relocations.js', 'swap.js'])
    additions.set(extra + name, Buffer.from(name));
  const path = (pin, name) => join(root, pin.directory, name);
  const record = () => JSON.parse(readFileSync(join(root, 'qualification.json')));
  return {root, assets, additions, path, record};
}

test('qualification snapshots preserve the linked control and share only immutable package bytes', t => {
  const {root, assets, additions, path, record} = fixture(t);
  const active = join(root, 'active.json');
  writeFileSync(active, 'release');
  const first = snapshot(root, assets, additions);
  assert.deepEqual(record(), first);
  assert.deepEqual(first.worker, {file:worker, sha256:hash, abi:'region.batch_v1'});
  assert.equal(first.developmentOnly, true);
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.version, version);
  assert.equal(first.emulatorJsVersion, '4.2.3');
  assert.equal(first.stateVersion, '4.2.3-1');
  assert.equal(first.coreSha256, digest(assets.get(core)));
  assert.notEqual(first.baseline.directory, first.rust.directory);
  for (const pin of [first.baseline, first.rust]) {
    assert.equal(pin.directory, pin.manifestSha256);
    assert.equal(verifyPackage(join(root, pin.directory)).manifestSha256, pin.manifestSha256);
  }
  const control = JSON.parse(readFileSync(path(first.baseline, 'manifest.json'))).files;
  const candidate = JSON.parse(readFileSync(path(first.rust, 'manifest.json'))).files;
  assert.deepEqual(Object.keys(candidate).filter(name => candidate[name] !== control[name]).sort(),
    [planner, ...additions.keys()].sort());
  assert.deepEqual(readFileSync(path(first.baseline, planner)), source);
  const staged = readFileSync(path(first.rust, planner), 'utf8');
  assert.equal(staged.split(hash).length, 2);
  assert.match(staged, /from '\.\/qualification\/adapter.js'/);
  assert.ok(staged.indexOf('await attachQualification(') < staged.indexOf('await optimizer.start('));
  const inode = pin => statSync(path(pin, core)).ino;
  const original = inode(first.baseline);
  assert.equal(inode(first.rust), original);
  assert.deepEqual(snapshot(root, assets, additions), first);

  additions.set(worker, Buffer.from('another build'));
  const changed = snapshot(root, assets, additions);
  assert.deepEqual(changed.baseline, first.baseline);
  assert.notDeepEqual(changed.rust, first.rust);
  assert.equal(inode(changed.rust), original);
  assert.equal(digest(readFileSync(path(first.rust, worker))), hash);
  assert.equal(digest(readFileSync(path(changed.rust, worker))), changed.worker.sha256);
  assert.equal(readFileSync(active, 'utf8'), 'release');
});

test('qualification rejects stale snapshots and unsafe overlays without advancing the index', t => {
  const {root, assets, additions, path, record} = fixture(t);
  const prior = snapshot(root, assets, additions);
  const tampered = path(prior.rust, worker);
  unlinkSync(tampered);
  writeFileSync(tampered, 'bad binary');
  assert.throws(() => snapshot(root, assets, additions), /checksum mismatch/);
  for (const name of [core, extra + '../private.js', extra + 'game.iso']) {
    const altered = new Map(additions).set(name, empty);
    assert.throws(() => snapshot(root, assets, altered), /asset scope|Invalid bundle route/);
  }
  assert.throws(() => snapshot(root, assets, new Map()), /asset scope/);
  assert.throws(() => instrument(Buffer.concat([source, source]), hash), /Unexpected qualification/);
  assert.throws(() => instrument(empty, hash), /Unexpected qualification/);
  assert.throws(() => instrument(source, 'not a digest'), /Unexpected qualification/);
  assert.deepEqual(record(), prior);
});

test('isolating assembly retains both exact pins and adds only the worker and planner hook', t => {
  const {root, assets, additions, path, record} = fixture(t);
  const normal = snapshot(root, assets, additions);
  const isolated = snapshot(root, assets, new Map(additions).set(extra + 'assembly.js', Buffer.from('module')));
  assert.deepEqual(record(), isolated);
  assert.equal(isolated.assembly, 'worker');
  assert.deepEqual(isolated.inline, normal.rust);
  assert.deepEqual(isolated.baseline, normal.baseline);
  assert.deepEqual(isolated.worker, normal.worker);
  const manifest = pin => JSON.parse(readFileSync(path(pin, 'manifest.json'))).files;
  const a = manifest(isolated.inline), b = manifest(isolated.rust);
  assert.deepEqual(Object.keys(b).filter(name => a[name] !== b[name]), [extra + 'assembly.js', planner]);
  assert.equal(Object.keys(a).length + 1, Object.keys(b).length);
  assert.equal(statSync(path(isolated.rust, worker)).ino, statSync(path(isolated.inline, worker)).ino);
  const text = readFileSync(path(isolated.rust, planner), 'utf8');
  assert.match(text, /from '\.\/qualification\/assembly.js'/);
  assert.ok(text.includes('await attachAssembly(core, optimizer, {...assemble, fragmentEntries:Boolean(keyParts.codegenMask & (1 << 16))}'));
  assert.match(text, /finally \{\s*signal\.removeEventListener\('abort', cancel\);\s*closeAssembly\(done\);/);
  assert.throws(() => instrument(source.toString().replace('assembleOptions:', 'options:'), hash, true),
    /assembly hooks/);
  assert.deepEqual(snapshot(root, assets, additions), normal);
  assert.ok(!Object.hasOwn(record(), 'inline') && !Object.hasOwn(record(), 'assembly'));
});

const key = {compilerVersion:0x72c00025, codegenMask:0x48270000, layout:0x225b3795};
class Probe {
  #count = 0;
  constructor(module) { assert.ok(module instanceof WebAssembly.Module); }
  lower(fragment) { ++this.#count; return {...fragment, changed:true}; }
  report() { return {changed:this.#count}; }
}

test('qualification attaches only after verifying the worker and each supported live key', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(url.href.endsWith('/qualification/region-worker.wasm'));
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    return new Response(empty);
  });
  for (const live of [key, {...key, codegenMask:0xc8270000, layout:0x9ad4b883}]) {
    const core = {}, stop = new AbortController();
    const optimizer = {assemble(fragments) { assert.equal(this, optimizer); return fragments; }};
    const task = attachQualification(core, optimizer, Probe, live, stop.signal, hash);
    assert.equal(core.dolphinQualification().state, 'loading');
    await task;
    const fragments = [{layout:live.layout, entries:[1]}];
    const [result] = optimizer.assemble(fragments);
    assert.equal(result.changed, true);
    assert.equal(result.entries, fragments[0].entries);
    assert.deepEqual(core.dolphinQualification(), {state:'ready', pass:'batch', sha256:hash, ...live, changed:1});
    assert.throws(() => optimizer.assemble([{layout:1}]), /Stale/);
    assert.equal(core.dolphinQualification().state, 'failed');
    assert.throws(() => optimizer.assemble(fragments), /Stale/);
  }
  assert.equal(request.mock.callCount(), 2);
});

test('incompatible keys, bad worker digests, cancellation and ABI mismatch prevent attachment', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(empty));
  const core = {}, stop = new AbortController();
  const original = () => assert.fail('unexpected assembly');
  const optimizer = {assemble:original};
  const attach = (override, sha = hash) =>
    attachQualification(core, optimizer, Probe, {...key, ...override}, stop.signal, sha);
  for (const override of [{compilerVersion:1}, {layout:0x9ad4b883}, {codegenMask:0x08270000}])
    await assert.rejects(attach(override), /Unsupported qualification/);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(attach({}, digest(source)), /worker mismatch/);
  stop.abort();
  await assert.rejects(attach({}), {name:'AbortError'});
  await assert.rejects(checkWorker(empty), /Invalid region worker imports/);
  assert.equal(optimizer.assemble, original);
  assert.equal(core.dolphinQualification().state, 'failed');
});

const options = {helpers:{}, pcOffset:0, memoryPages:2, chain:true, fragmentEntries:true};
function fragment(entry = 256) {
  return {entry, entries:[entry], layout:key.layout, heapBases:[64, 128], relocs:[],
    code:Uint8Array.of(0, 0x41, 0, 0x0b)};
}

// Deterministic transport for testing failures at a specific boundary.
// The linked test below runs the actual isolated module on a second thread.
async function channel(inputOptions = options, inputKey = key, expected = options) {
  const core = {}, stop = new AbortController();
  const optimizer = {cancel() { this.cancelled = true; }};
  let terminated = 0, sent;
  const port = {
    postMessage(message, transfer) {
      assert.equal(transfer, undefined);
      sent = structuredClone(message);
    },
    terminate() { ++terminated; }
  };
  function reply(overrides = {}) {
    const {id} = sent;
    const totals = {fragments:id, changed:id, refused:0, inputBytes:id*4, outputBytes:id*4};
    const report = {state:'ready', pass:'batch', sha256:hash, ...key, compiled:id, ...totals,
      stages:stages.map(pass => ({pass, ...totals}))};
    port.onmessage({data:{id, report, ...(id && {bytes:Uint8Array.from(empty)}), ...overrides}});
  }
  const task = attachAssembly(core, optimizer, inputOptions, inputKey, stop.signal, hash, () => port);
  assert.equal(core.dolphinQualification().state, 'loading');
  assert.deepEqual(sent, {id:0, options:expected, key, sha256:hash});
  reply();
  const close = await task;
  return {core, optimizer, stop, close, port, reply, sent:() => sent, terminated:() => terminated};
}

test('worker initialization projects only the key, assembler options and scalar signatures', async () => {
  const privateData = new Uint8Array(new SharedArrayBuffer(32));
  const expected = {...options, helpers:{read:{params:['i32', 'i64'], results:['f64']}}};
  const params = Object.assign(['i32', 'i64'], {privateData});
  const input = {...options, privateData, helpers:{read:{params, results:['f64'], privateData}}};
  const ch = await channel(input, {...key, privateData}, expected);
  assert.ok(!Object.hasOwn(ch.core.dolphinQualification(), 'privateData'));
  const relocs = [
    {kind:'dispatch', offset:1}, {kind:'hint', offset:1, likely:false},
    {kind:'jump', offset:1, targetPc:256}, {kind:'call', offset:1, targetPc:260},
    {kind:'import', offset:1, name:'read'},
    {kind:'heap', offset:1, name:'ram_base', form:'const'},
    {kind:'heap', offset:1, name:'l1_base', form:'offset'}
  ];
  const job = ch.optimizer.assemble([{...fragment(), relocs:relocs.map(r => ({...r, privateData}))}]);
  assert.deepEqual(ch.sent().fragments[0].relocs, relocs);
  ch.reply();
  await job;
  ch.close({compiled:1});
});

test('invalid initialization fields are refused before the worker receives any data', async () => {
  const shared = new SharedArrayBuffer(32);
  for (const [configuration, live, sha] of [
    [{...options, memoryPages:shared}, key, hash],
    [{...options, helpers:shared}, key, hash],
    [{...options, helpers:{bad:{params:['i32'], results:[shared]}}}, key, hash],
    [{...options, helpers:{bad:{params:shared, results:[]}}}, key, hash],
    [{...options, fragmentEntries:false}, key, hash],
    [options, {...key, layout:shared}, hash],
    [options, key, shared]
  ]) {
    const core = {}, optimizer = {cancel() {}};
    await assert.rejects(attachAssembly(core, optimizer, configuration, live, new AbortController().signal,
      sha, () => assert.fail('Unexpected worker')), /Invalid qualification/);
    assert.equal(core.dolphinQualification().state, 'failed');
  }
});

test('worker mode posts only owned fragment fields and retires with consistent counters', async () => {
  const ch = await channel();
  const input = [{...fragment(), unneeded:'discard'}];
  const job = ch.optimizer.assemble(input);
  assert.deepEqual(ch.sent(), {id:1, fragments:[fragment()]});
  assert.notEqual(ch.sent().fragments[0].code.buffer, input[0].code.buffer);
  ch.reply();
  assert.deepEqual(await job, Uint8Array.from(empty));
  const second = ch.optimizer.assemble([fragment()]);
  ch.reply();
  await second;
  ch.close({compiled:2});
  const stats = ch.core.dolphinQualification();
  assert.equal(stats.state, 'ready');
  assert.equal(stats.assembly, 'worker');
  assert.equal(stats.compiled, 2);
  assert.equal(stats.changed, 2);
  assert.equal(ch.terminated(), 1);
  stats.stages[0].changed = -1;
  assert.equal(ch.core.dolphinQualification().stages[0].changed, 2);
  await assert.rejects(ch.optimizer.assemble([fragment()]));
  assert.equal(ch.terminated(), 1);
});

test('assembly rejects stale, shared and oversized backing buffers without posting them', async () => {
  for (const override of [
    {layout:1}, {code:new Uint8Array(new SharedArrayBuffer(16))},
    {code:new Uint8Array(1024).subarray(0, 4)}, {relocs:[{kind:'unknown', offset:1}]},
    {entries:[8]}, {heapBases:[64, {}]}
  ]) {
    const ch = await channel();
    await assert.rejects(ch.optimizer.assemble([{...fragment(), ...override}]));
    assert.equal(ch.sent().id, 0);
    assert.equal(ch.core.dolphinQualification().state, 'failed');
    assert.equal(ch.terminated(), 1);
  }
});

test('abort, overlapping requests, worker errors and stale replies fail the entire session', async () => {
  for (const reason of ['abort', 'overlap', 'error', 'messageerror', 'cancel', 'out-of-order',
    'wrong-layout', 'wrong-digest', 'bad-count', 'corrupt-stage', 'shared-output', 'pooled-output', 'exception']) {
    const ch = await channel();
    const late = ch.port.onmessage;
    const job = ch.optimizer.assemble([fragment()]);
    const rejected = assert.rejects(job, /assembly failed/);
    if (reason === 'abort') ch.stop.abort();
    else if (reason === 'overlap') await assert.rejects(ch.optimizer.assemble([fragment()]));
    else if (reason === 'error') ch.port.onerror({preventDefault() {}});
    else if (reason === 'messageerror') ch.port.onmessageerror();
    else if (reason === 'cancel') { ch.optimizer.cancel(); ch.reply(); }
    else if (reason === 'out-of-order') ch.reply({id:2});
    else if (reason === 'shared-output') ch.reply({bytes:new Uint8Array(new SharedArrayBuffer(8))});
    else if (reason === 'pooled-output') ch.reply({bytes:new Uint8Array(1024).subarray(0, 8)});
    else if (reason === 'exception') ch.reply({failed:true});
    else {
      ch.port.onmessage = ({data}) => {
        if (reason === 'wrong-layout') data.report.layout = 1;
        if (reason === 'wrong-digest') data.report.sha256 = digest(source);
        if (reason === 'bad-count') data.report.changed = 0;
        if (reason === 'corrupt-stage') data.report.stages[1].inputBytes = 1;
        late({data});
      };
      ch.reply();
    }
    await rejected;
    late({data:{id:1}});
    assert.equal(ch.optimizer.cancelled, true);
    assert.equal(ch.core.dolphinQualification().state, 'failed');
    assert.throws(() => ch.close({compiled:0}), /Incomplete/);
    assert.equal(ch.terminated(), 1);
  }
});

test('worker readiness is revoked on initialization failure or mismatched optimizer totals', async () => {
  for (const done of [undefined, {compiled:1}]) {
    const ch = await channel();
    assert.throws(() => ch.close(done), /Incomplete/);
    assert.equal(ch.core.dolphinQualification().state, 'failed');
    assert.equal(ch.terminated(), 1);
  }
  const core = {}, optimizer = {cancel() {}};
  const stop = new AbortController();
  let terminated = false;
  const port = {postMessage() { throw Error('clone failed'); }, terminate() { terminated = true; }};
  await assert.rejects(attachAssembly(core, optimizer, options, key, stop.signal, hash, () => port),
    /clone failed/);
  assert.equal(terminated, true);
  assert.equal(core.dolphinQualification().state, 'failed');
});

const target = new URL('../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const assemblerPath = 'data/cores/dolphin-webgpu/devices/aot-region-module.js';
const assembler = new URL('../emulatorjs-build/dolphin-webgpu/devices/aot-region-module.js', import.meta.url);

// Run the exact staged module in a Node thread. Adapt only the browser
// worker event transport and package-local fetch. No disc or core is used.
function threadedWorker(t, url) {
  const boot = `
    import {parentPort, workerData} from 'node:worker_threads';
    import {readFileSync} from 'node:fs';
    globalThis.self = globalThis;
    globalThis.WorkerGlobalScope = Object;
    globalThis.fetch = async url => new Response(readFileSync(url));
    globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
    globalThis.close = () => parentPort.close();
    await import(workerData);
    parentPort.on('message', data => self.onmessage({data}));
  `;
  const thread = new Worker(new URL('data:text/javascript,' + encodeURIComponent(boot)),
    {workerData:url.href, execArgv:[]});
  const port = {
    postMessage:data => thread.postMessage(data),
    terminate:() => thread.terminate()
  };
  t.after(() => thread.terminate());
  thread.on('message', data => port.onmessage?.({data}));
  thread.on('messageerror', () => port.onmessageerror?.());
  thread.on('error', error => {
    t.diagnostic(error.message);
    port.onerror?.({preventDefault() {}});
  });
  return port;
}

// The dead state load and folded add save ten bytes before every site.
// Keep the input in reverse relocation order, including duplicate hints.
function linkedFragments({claimEntries, paddedSleb, paddedUleb}, layout) {
  const code = [1, 9, 0x7f, 0x20, 0, 0x28, 2, 20, 0x21, 8, 0x41, 1, 0x21, 8,
    0x20, 0, 0x20, 8, 0x41, 1, 0x6a, 0x21, 9, 0x1a];
  const relocs = [];
  function site(details, immediate = paddedUleb(0)) {
    relocs.push({offset:code.length, ...details});
    code.push(...immediate);
  }
  code.push(0x41);
  site({kind:'heap', name:'ram_base', form:'const'}, paddedSleb(64));
  code.push(0x1a, 0x20, 0, 0x28, 2);
  site({kind:'heap', name:'l1_base', form:'offset'}, paddedUleb(132));
  code.push(0x1a, 0x41, 0);
  site({kind:'hint', likely:true}, []);
  site({kind:'hint', likely:true}, []);
  code.push(0x04, 0x40, 0x20, 0, 0x10);
  site({kind:'import', name:'step'});
  code.push(0x1a, 0x20, 0, 0x10);
  site({kind:'call', targetPc:264});
  code.push(0x1a, 0x20, 0, 0x12);
  site({kind:'jump', targetPc:264});
  code.push(0x0b, 0x20, 0, 0x12);
  site({kind:'dispatch'});
  code.push(0x0b);
  return claimEntries([
    {...fragment(), layout, entries:[256, 260], code:Uint8Array.from(code), relocs:relocs.reverse()},
    {...fragment(264), layout, entries:[260, 264]}, {...fragment(260), layout}
  ]);
}

test('linked worker matches inline Rust bytes, moved relocations, entry ownership and every counter', {
  skip:existsSync(target) && existsSync(assembler) ? false : 'Requires the local region worker and staged player'
}, async t => {
  const {root, assets, additions, path} = fixture(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({type:'module'}));
  assets.set(assemblerPath, readFileSync(assembler));
  additions.set(worker, readFileSync(target));
  for (const file of ['adapter.js', 'assembly.js'])
    additions.set(extra + file, readFileSync(new URL('../scripts/qualification/' + file, import.meta.url)));
  for (const file of ['pipeline.js', 'lower.js', 'relocations.js', 'swap.js'])
    additions.set(extra + file, readFileSync(new URL('./rust-regions/' + file, import.meta.url)));
  const pins = snapshot(root, assets, additions);
  const url = pathToFileURL(path(pins.rust, extra + 'assembly.js'));
  const asm = await import(pathToFileURL(path(pins.inline, assemblerPath)));
  const wasm = await WebAssembly.compile(additions.get(worker));
  const opts = {...options, helpers:{step:{params:['i32'], results:['i32']}}};
  for (const live of [key, {...key, codegenMask:0xc8270000, layout:0x9ad4b883}]) {
    const pipeline = new BatchPipeline(wasm);
    const core = {}, optimizer = {cancel() { this.cancelled = true; }};
    const stop = new AbortController();
    const close = await attachAssembly(core, optimizer, opts, live, stop.signal, pins.worker.sha256,
      () => threadedWorker(t, url));
    const fragments = linkedFragments(asm, live.layout);
    assert.deepEqual(fragments.map(f => f.entries), [[256, 260], [264]]);
    const original = structuredClone(fragments);
    for (let i = 0; i < 2; ++i) {
      const edited = fragments.map(f => pipeline.lower(f));
      assert.deepEqual(edited[0].relocs, original[0].relocs.map(r => ({...r, offset:r.offset - 10})));
      const expected = asm.assembleRegion(edited, opts);
      assert.deepEqual(expected.entries, [[256, 0], [260, 0], [264, 1]]);
      const result = await optimizer.assemble(fragments);
      assert.deepEqual(result, expected.bytes);
      const compiled = new WebAssembly.Module(result);
      assert.equal(asm.regionModuleLayout(compiled), live.layout);
      assert.deepEqual(asm.regionModuleEntries(compiled), [256, 260, 264]);
      assert.deepEqual(fragments, original);
    }
    close({compiled:2});
    assert.deepEqual(core.dolphinQualification(), {
      ...pipeline.report(), ...live, state:'ready', pass:'batch', sha256:pins.worker.sha256,
      assembly:'worker', compiled:2
    });
  }
});
