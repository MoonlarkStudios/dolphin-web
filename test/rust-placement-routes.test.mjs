// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {installRam} from './rust-regions/expressions.js';
import {BatchPipeline, CheckedBatch, stages} from './rust-regions/pipeline.js';
import {placement} from './rust-regions/placement.js';
import {placementBatch} from './rust-regions/placement-proof.js';
import {placementInputs, placementLabInputs} from './rust-regions/placement-routes.mjs';
import {rustRoutes, workerPath} from './rust-regions/routes.mjs';

const optimizer = '/player/devices/aot-optimizer.js';
const translator = '/player/devices/aot-orchestrator.js';

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/src/';
test('machine diagnostics compose both placement hooks with one final assembly', {
  skip:!existsSync(pinned+'aot-optimizer.js')
}, () => {
  const assembler = '/player/devices/aot-region-module.js';
  const input = [optimizer,translator,assembler].map(path => [path,pinned+path.split('/').at(-1)]);
  for (const mode of ['placementMachine','placementTransfer']) {
    assert.throws(() => rustRoutes(new Map(input),mode,'registers'),/placement pass/);
    for (const pass of [undefined,'batch']) {
      const routes = new Map(input);
      const transform = rustRoutes(routes,mode,pass);
      const source = transform(optimizer);
      const grow = transform(translator);
      const call = 'await machine.placement(fragments, this.chain, globalThis.placementStudy, '+Boolean(pass);
      assert.equal(source.split(call).length,2);
      assert.ok(source.includes('globalThis.placementStudy.group(m,groups);'));
      const claim = source.indexOf('globalThis.placementStudy.capture(unit,result,fragments);');
      const accepted = source.indexOf('machine.remember(batch[n], r)');
      assert.ok(accepted > 0 && claim > accepted && claim < source.indexOf(call));
      assert.ok(!source.includes('globalThis.placementStudy.lower('));
      assert.ok(grow.includes('globalThis.machineTranslation(m, f, result.fragment);'));
      assert.ok(grow.includes('globalThis.placementStudy.continuation(f.entry,next.fragment);'));
      assert.equal(routes.has('/player/region-worker.wasm'),Boolean(pass));
      const counters = mode === 'placementTransfer';
      assert.equal(source.includes('group => this.assemble(group), probe)'),counters);
      assert.equal(routes.has('/player/census.wasm'),counters);
      assert.equal(transform(assembler,'unchanged') !== 'unchanged',counters);
    }
  }
});

test('batch routes only lower after placement capture and leave other optimizer paths alone', t => {
  const dir = mkdtempSync(join(tmpdir(),'placement-routes-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const assemble = 'await this.assemble(fragments)';
  const source = [
    'groups.push(...groupRegions(m, order, { maxFunctions: this.maxFunctions }));',
    'if (!result.fragments.length && result.refused.length &&',
    'const fragments = claimEntries(result.fragments);',assemble
  ];
  const input = new Map([[optimizer,join(dir,'optimizer.js')],[translator,join(dir,'translator.js')]]);
  writeFileSync(input.get(optimizer),source.join('\n'));
  writeFileSync(input.get(translator),'continuations.push(next.fragment);');
  const regular = new Map(input), batch = new Map(input);
  const first = rustRoutes(regular,'placement')(optimizer);
  const second = rustRoutes(batch,'placement','batch')(optimizer);
  assert.ok(first.includes(assemble) && !first.includes('.lower('));
  assert.equal(second,first.replace(assemble,'await this.assemble(globalThis.placementStudy.lower(fragments))'));
  assert.ok(second.indexOf('capture(unit,result,fragments)') > 0);
  assert.equal(batch.get('/player/region-worker.wasm'),workerPath);
  for (const [routes,files] of [[regular,placementLabInputs],[batch,placementInputs]])
    assert.deepEqual([...routes.values()].slice(2).sort(),[...files].sort());
  assert.throws(() => rustRoutes(batch,'placement','registers'));
  for (const parts of [source.slice(0,-1),[...source,assemble],source.toReversed()]) {
    writeFileSync(input.get(optimizer),parts.join('\n'));
    assert.throws(() => rustRoutes(batch,'placement','batch'),/assembly hook/);
  }
});

const a = 0x8000_0100, b = a+64;
const member = entry => ({entry,ranges:[[entry,entry+32]],hash:'1'.repeat(16),sha256:'2'.repeat(64)});
function fragment(entry,ram) {
  const code = Uint8Array.of(0,65,0,0,0,0,0,26,11);
  const relocs = [installRam(code,2,ram)];
  return {entry,entries:[entry],code,relocs,layout:5,heapBases:[ram,128]};
}

function trial(pipeline,{apply = false,audit = false,ram = 64,edit = () => {},outputTables} = {}) {
  const functions = [a,b].map(member);
  const owners = [a,b].map((entry,group) => ({entry,entries:[entry],cpuUs:1,group}));
  const edges = [{from:a,to:b,kind:'direct',transfers:100}];
  const policy = {begin_v1:() => 1,member_v1:() => 1,edge_v1:() => 1,plan_v1:() => 1,cluster_v1:() => 1};
  const study = placementBatch(proof => placement({owners,edges},apply,policy,proof),undefined,pipeline,audit,outputTables);
  const groups = [[0],[1]];
  study.group({id:4,functions},groups);
  assert.deepEqual(groups,apply ? [[0,1]] : [[0],[1]]);
  const batches = groups.toReversed().map(indices => {
    const members = indices.map(i => functions[i]);
    const fragments = members.map(m => fragment(m.entry,ram));
    for (const f of fragments) edit(f);
    const claimed = fragments.map(f => ({...f,entries:f.entries.slice()}));
    study.capture({module:4,members},{fragments,refused:[]},claimed);
    return claimed;
  });
  return {study,batches};
}

function pipeline(change = f => f,matched) {
  let fragments = 0;
  return {lower(f) { ++fragments; return change(f); },report:() => ({fragments,matched})};
}

async function run(compiler,options) {
  const {study,batches} = trial(compiler,options);
  const originals = structuredClone(batches);
  for (const batch of batches) study.lower(batch);
  assert.deepEqual(batches,originals);
  return study.report({audit:options?.audit});
}

test('post-claim digest binds output bytes and relocation identity independently of placement and heap', async () => {
  const first = await run(pipeline());
  const copy = f => ({...f,code:f.code.slice()});
  const other = await run(pipeline(copy,2),{audit:true,apply:true,ram:0x9000_0000});
  assert.deepEqual(first.batch,other.batch);
  assert.ok(!('matched' in other.batch));
  assert.ok(other.audit);
  for (const change of [
    f => ({...f,code:Uint8Array.of(...f.code,11)}),
    f => ({...f,relocs:[{...f.relocs[0],form:'offset'}]})
  ]) {
    const changed = await run(pipeline(change));
    assert.deepEqual(changed.proof,first.proof);
    assert.notEqual(changed.batch.digest,first.batch.digest);
  }
});

test('the second output digest covers accepted and unchanged claims and never edits executable bytes', async () => {
  const lowered = pipeline(f => f.entry === a ? {...f,code:Uint8Array.of(...f.code,11)} : f);
  let seen = 0;
  const outputTables = {
    copy(bytes,length) {
      ++seen;
      if (length === 9) return;
      const copy = bytes.slice();
      copy[copy.length-1] = 1;
      return copy;
    },
    verify:async () => ({fres:1,frsqrte:0})
  };
  const checked = await run(lowered,{outputTables});
  assert.equal(seen,2);
  const raw = await run(pipeline(f => f.entry === a ? {...f,code:Uint8Array.of(...f.code,11)} : f));
  assert.deepEqual(checked.batch,raw.batch);
  assert.ok(!('outputTables' in raw));
  const normalized = await run(pipeline(f => f.entry === a ? {...f,code:Uint8Array.of(...f.code,1)} : f));
  assert.deepEqual(checked.outputTables,{fres:1,frsqrte:0,digest:normalized.batch.digest});
  await assert.rejects(run(pipeline(),{outputTables:{...outputTables,verify:async () => { throw Error('link'); }}}),/link/);
});

test('cross-link verification rehashes even a pipeline result with unchanged object identity', async () => {
  const outputTables = {copy:() => undefined,verify:async () => ({fres:0,frsqrte:0})};
  const original = await run(pipeline(),{outputTables});
  const {study,batches} = trial(pipeline(f => {
    f.code[f.code.length-1] = 0;
    return f;
  }),{outputTables});
  for (const batch of batches) study.lower(batch);
  const changed = await study.report();
  assert.deepEqual(changed.proof,original.proof);
  assert.notEqual(changed.batch.digest,original.batch.digest);
  assert.equal(changed.outputTables.digest,changed.batch.digest);
});

test('reject missing or duplicated claims, stale ownership, caught failures and audit mismatches', async () => {
  for (const change of [f => ({...f,entries:f.entries.slice()}), f => ({...f,layout:0}), () => { throw Error(); }]) {
    const {study,batches} = trial(pipeline(change));
    assert.throws(() => study.lower(batches[0]));
    await assert.rejects(study.report(),/coverage/);
  }
  const {study,batches} = trial(pipeline());
  study.lower(batches[0]);
  await assert.rejects(study.report(),/coverage/);
  const duplicate = trial(pipeline());
  for (const batch of duplicate.batches) duplicate.study.lower(batch);
  assert.throws(() => duplicate.study.lower(duplicate.batches[0]),/ownership/);
  await assert.rejects(duplicate.study.report(),/coverage/);
  await assert.rejects(run(pipeline(undefined,1),{audit:true}),/coverage/);
  await assert.rejects(run(pipeline(undefined,2)),/coverage/);
});

const worker = new URL('../'+workerPath,import.meta.url);
test('linked timing and checked preparation publish identical five-stage receipts', {
  skip:existsSync(worker) ? false : 'Requires the local region worker'
}, async () => {
  const module = new WebAssembly.Module(readFileSync(worker));
  const edit = f => {
    if (f.entry !== a) return;
    // Synthetic dead GPR load and fold, identical to the qualification check.
    f.code = Uint8Array.from(Buffer.from('01097f20002802142108410121082000200841016a21091a0b','hex'));
    f.relocs = [];
  };
  const first = await run(new BatchPipeline(module),{edit});
  const second = await run(new CheckedBatch(module,f => f),{edit,apply:true,audit:true,ram:1024});
  assert.deepEqual(first.batch,second.batch);
  assert.deepEqual(first.batch.stages.map(s => s.pass),stages);
  assert.equal(first.batch.changed,1);
  assert.equal(first.batch.inputBytes-first.batch.outputBytes,10);
  assert.match(first.batch.digest,/^[0-9a-f]{64}$/);
});
