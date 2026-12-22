// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {requiredRuntime, verifyPackage} from '../scripts/player-package.mjs';
import {extra, gpu, placementFiles, planner, snapshot, worker} from '../scripts/qualification/snapshot.mjs';
import {placementHooks} from './rust-regions/placement-routes.mjs';

const optimizer = gpu+'devices/aot-optimizer.js';
const translator = gpu+'devices/aot-orchestrator.js';
const folder = gpu+'placement/';
const plan = `
  function groupRegions() { return [[0]]; }
  function claimEntries(input) { return input; }
  export function run(m,unit,result) {
    const groups = [], order = [];
    groups.push(...groupRegions(m, order, { maxFunctions: this.maxFunctions }));
    if (!result.fragments.length && result.refused.length && result.done) return [];
    const fragments = claimEntries(result.fragments);
    return groups;
  }`;
const grow = 'export function add(f,next,continuations) { continuations.push(next.fragment); }';
const read = path => readFileSync(new URL('../'+path,import.meta.url));
const key = {compilerVersion:0x72c00025,codegenMask:0x48270000,layout:0x225b3795};

// Only the loader and the inactive policy case are exercised here. No
// eligible owner should invoke the policy, so all synthetic exports trap.
const empty = Buffer.from('0061736d01000000','hex');
function policy() {
  const names = ['begin_v1','member_v1','edge_v1','plan_v1','cluster_v1'];
  const exports = [names.length,...names.flatMap(s => [s.length,...Buffer.from(s),0,0])];
  return Buffer.from([...empty,1,4,1,0x60,0,0,3,2,1,0,7,exports.length,...exports,10,5,1,3,0,0,11]);
}

function fixture(t) {
  const out = mkdtempSync(join(tmpdir(),'placement-package-'));
  t.after(() => rmSync(out,{recursive:true,force:true}));
  writeFileSync(join(out,'package.json'),'{"type":"module"}');
  const assets = new Map(requiredRuntime.map(name => [name,Buffer.from(name)]));
  assets.set(planner,read('browser/regions.js'));
  assets.set(optimizer,Buffer.from(plan));
  assets.set(translator,Buffer.from(grow));
  assets.set('sources.json',Buffer.from('{}'));
  assets.set('licenses/example.txt',Buffer.from('license'));
  const additions = new Map([[worker,empty]]);
  for (const name of ['adapter.js','pipeline.js','lower.js','relocations.js','swap.js','assembly.js'])
    additions.set(extra+name,Buffer.from(name));
  additions.set(extra+'adapter.js',read('scripts/qualification/adapter.js'));
  const files = new Map(Array.from(placementFiles,([name,path]) =>
    [name,name === 'region_placement.wasm' ? policy() : read(path)]));
  return {out,assets,additions,files};
}

test('placement shares only a fixed set of private lab files and preserves both assembly hooks', t => {
  const {out,assets,additions,files} = fixture(t);
  const pair = snapshot(out,assets,additions,files);
  assert.equal(pair.placement,true);
  const manifest = pin => {
    const dir = join(out,pin.directory);
    assert.equal(verifyPackage(dir).manifestSha256,pin.manifestSha256);
    return JSON.parse(readFileSync(join(dir,'manifest.json'))).files;
  };
  const original = manifest(pair.baseline);
  const expected = ['setup.js','plan.js','placement.js','placement-proof.js','placement-tables.js','expressions.js',
    'expression-packets.js','expression-paths.js','region_placement.wasm'].map(name => folder+name);
  assert.deepEqual(Object.keys(original).filter(name => name.startsWith(folder)),expected.sort());
  for (const pin of [pair.baseline,pair.inline,pair.rust]) {
    const staged = manifest(pin);
    for (const key of [...expected,optimizer,translator]) assert.equal(staged[key],original[key]);
    const text = readFileSync(join(out,pin.directory,planner),'utf8');
    assert.match(text,/if \(globalThis\.placementStudy\) observePlan\(core\);/);
    assert.ok(text.indexOf('observePlan(core)') < text.indexOf('let done;'));
    assert.match(text,/let done;\s+optimizer.addEventListener\(/);
    assert.match(text,/checkPlacement\(\);\s+await optimizer.start/);
    if (pin === pair.inline) {
      assert.match(text,/globalThis\.placementStudy \? combinePlacement : undefined\);/);
      assert.ok(text.indexOf('observePlan(core)') < text.indexOf('await attachQualification('));
      assert.ok(text.indexOf('await attachQualification(') < text.indexOf('checkPlacement();'));
    } else assert.doesNotMatch(text,/combinePlacement/);
  }
  assert.deepEqual(snapshot(out,assets,additions,files),pair);
  assert.throws(() => snapshot(out,assets,additions),/separate lab/);
  const regular = fixture(t);
  const normal = snapshot(regular.out,assets,additions);
  assert.ok(!normal.placement);
  assert.deepEqual(readFileSync(join(regular.out,normal.baseline.directory,optimizer)),Buffer.from(plan));
  assert.doesNotMatch(readFileSync(join(regular.out,normal.inline.directory,planner),'utf8'),/combinePlacement/);
  assert.throws(() => snapshot(regular.out,assets,additions,files),/separate lab/);
});

test('hook drift, wrong ABI and non-allowlisted files are rejected', t => {
  const {out,assets,additions,files} = fixture(t);
  const [source,body] = placementHooks(plan,grow);
  assert.match(source,/globalThis\.placementStudy\.group\(m,groups\)/);
  assert.match(body,/globalThis\.placementStudy\.continuation\(/);
  for (const [a,b] of [[plan+plan,grow],[plan,''],['',grow]])
    assert.throws(() => placementHooks(a,b,true),/placement hook/);
  assert.throws(() => snapshot(out,assets,additions,new Map(files).set('region_placement.wasm',empty)),/policy/);
  assert.throws(() => snapshot(out,assets,additions,new Map(files).set('profile.json',empty)),/placement assets/);
  assert.throws(() => snapshot(out,new Map(assets).set(folder+'profile.json',empty),additions),/asset scope/);
  const stale = read('browser/regions.js').toString().replace('await optimizer.start','await changed.start');
  assert.throws(() => snapshot(out,new Map(assets).set(planner,Buffer.from(stale)),additions,files),/placement planner/);
});

test('unbound optimizer stays idle, then one explicit activation receives the actual translation', async t => {
  const {out,assets,additions,files} = fixture(t);
  const pair = snapshot(out,assets,additions,files);
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  for (const [apply,pin] of [[false,pair.baseline],[true,pair.rust]]) {
    globalThis.window = {};
    const url = name => pathToFileURL(join(out,pin.directory,name));
    const fetch = t.mock.method(globalThis,'fetch',async path => {
      assert.equal(path.href,url(folder+'region_placement.wasm').href);
      return new Response(readFileSync(path),{headers:{'Content-Type':'application/wasm'}});
    });
    const opt = await import(url(optimizer));
    const tr = await import(url(translator));
    const member = {entry:256,ranges:[[256,264]],hash:'a'.repeat(16),sha256:'b'.repeat(64)};
    const unit = {module:0,members:[member]};
    const run = () => {
      const fragment = entry => ({entry,entries:[entry],layout:1,heapBases:[4,8],
        code:Uint8Array.of(0,11),relocs:[]});
      const fragments = [fragment(256)];
      tr.add(member,{fragment:fragment(260)},fragments);
      return opt.run({id:0,functions:[member]},unit,{fragments,refused:[]});
    };
    assert.deepEqual(run(),[[0]]);
    assert.equal(fetch.mock.callCount(),0);
    assert.equal(window.placementStudy,undefined);
    const {preparePlacement} = await import(url(folder+'setup.js'));
    const data = JSON.stringify({owners:[256,260].map(entry => ({entry,entries:[entry],group:0,cpuUs:1})),edges:[]});
    await assert.rejects(preparePlacement({apply:1,data}),/activation/);
    await preparePlacement({apply,data});
    await assert.rejects(preparePlacement({apply,data}),/activation/);
    assert.equal(fetch.mock.callCount(),1);
    assert.deepEqual(run(),[[0]]);
    const report = await window.placementStudy.report();
    assert.equal(report.applied,apply);
    assert.equal(report.proof.continuations,1);
    assert.equal(report.proof.claimed,2);
    assert.equal(report.plan.clusters,0);
    fetch.mock.restore();
  }
});

// Only the pipeline implementation is synthetic. Use the packaged inline
// adapter, live ESM hook binding, ownership proof and placement reports.
async function inline(t) {
  const {out,assets,additions,files} = fixture(t);
  const pair = snapshot(out,assets,additions,files);
  const url = name => pathToFileURL(join(out,pair.inline.directory,name));
  const setup = await import(url(folder+'setup.js'));
  const {attachQualification} = await import(url(extra+'adapter.js'));
  const opt = await import(url(optimizer));
  const previous = globalThis.window;
  const core = {HEAPU8:new Uint8Array(128)};
  globalThis.window = {EJS_emulator:{Module:core}};
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const requests = t.mock.method(globalThis,'fetch',async path => {
    assert.ok([url(worker).href,url(folder+'region_placement.wasm').href].includes(path.href));
    return new Response(readFileSync(path),{headers:{'Content-Type':'application/wasm'}});
  });
  const data = JSON.stringify({owners:[{entry:256,entries:[256],group:0,cpuUs:1}],edges:[]});
  const activate = (batch = true,apply = true) => setup.preparePlacement({apply,data,batch});
  const sink = {assemble:fragments => fragments};
  let instances = 0;
  class Probe {
    #calls = 0;
    constructor(module) {
      assert.ok(module instanceof WebAssembly.Module);
      ++instances;
    }
    lower(f) {
      ++this.#calls;
      return {...f,code:Uint8Array.of(0,11)};
    }
    report() {
      return {fragments:this.#calls,changed:this.#calls,refused:0,inputBytes:3*this.#calls,
        outputBytes:2*this.#calls};
    }
  }
  const attach = (sha = pair.worker.sha256) => attachQualification(core,sink,Probe,key,
    new AbortController().signal,sha,setup.combinePlacement);
  return {activate,attach,core,opt,setup,sink,requests,instances:() => instances};
}

test('inline composition consumes one verified pipeline once per claimed fragment', async t => {
  const {activate,attach,core,opt,setup,sink,requests,instances} = await inline(t);
  await assert.rejects(activate(true,false),/activation/);
  await assert.rejects(activate(1),/activation/);
  await activate();
  assert.equal(typeof window.placementStudy.report,'function');
  assert.equal(setup.labPlacement,undefined);
  await attach();
  setup.checkPlacement();
  assert.equal(instances(),1);
  assert.equal(requests.mock.callCount(),2);
  const member = {entry:256,ranges:[[256,264]],hash:'a'.repeat(16),sha256:'b'.repeat(64)};
  const input = [{entry:256,entries:[256],layout:key.layout,heapBases:[4,8],
    code:Uint8Array.of(0,1,11),relocs:[]}];
  opt.run({id:0,functions:[member]},{module:0,members:[member]},{fragments:input,refused:[]});
  const [output] = sink.assemble(input);
  assert.equal(output.code.length,2);
  assert.equal(input[0].code.length,3);
  const receipt = await window.placementStudy.report({audit:true});
  assert.ok(receipt.applied && receipt.audit && receipt.proof.tables);
  assert.equal(receipt.batch.fragments,1);
  assert.equal(core.dolphinQualification().changed,1);
  assert.equal(receipt.batch.outputBytes,2);
  assert.match(receipt.batch.digest,/^[0-9a-f]{64}$/);
  assert.throws(() => setup.combinePlacement({lower() {},report() {}}),/composition/);
  await assert.rejects(window.placementStudy.report(),/composition/);
});

test('wrong worker cannot consume a pending placement before hash verification', async t => {
  const {activate,attach,core,instances,setup} = await inline(t);
  await activate();
  await assert.rejects(attach('0'.repeat(64)),/worker mismatch/);
  assert.equal(core.dolphinQualification().state,'failed');
  assert.equal(instances(),0);
  assert.throws(setup.checkPlacement,/composition/);
  await assert.rejects(attach(),/composition/);
});

test('no silent baseline fallback or implicit batch when the wrong adapter attaches', async t => {
  const {activate,attach,core,setup} = await inline(t);
  setup.checkPlacement();
  await activate(false);
  await assert.rejects(attach(),/composition/);
  assert.equal(core.dolphinQualification().state,'failed');
  await assert.rejects(window.placementStudy.report(),/composition/);
});
