// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {bindLoadProbe} from './rust-regions/load-live.js';
import {loadArms,loadDifference,loadInputs} from './rust-regions/load-routes.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {analysisPath,censusPath,directWorkerPath,rustRoutes} from './rust-regions/routes.mjs';

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const inputs = [[optimizer,pinned+'aot-optimizer.js'],[translator,pinned+'aot-orchestrator.js']];

test('load probe keeps the original claim, audits the batch and assembles the marked group once', {
  skip:!existsSync(inputs[0][1])
}, () => {
  const routes = new Map(inputs);
  const rewrite = rustRoutes(routes,'placementProbe','loads');
  const a = rewrite(optimizer), b = rewrite(translator);
  const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
  const call = 'this.assemble(globalThis.loadGroupStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
  assert.ok(claim > 0 && claim < a.indexOf(call));
  assert.equal(a.split(call).length,2);
  assert.equal(a.split('placementStudy.lower(').length,2);
  assert.equal(b.split('loadGroupStudy.capture(m, f, result);\n  return result;').length,2);
  assert.ok(b.includes('placementStudy.continuation('));
  assert.ok(a.includes('window.loadGroupSelection,instrumentSites)'));
  assert.ok(a.includes('delete window.loadGroupSelection;'));
  assert.doesNotMatch(a+b,/registerRunStudy|gatherStudy|dispatchStudy/);
  assert.equal(routes.get('/player/analysis.wasm'),analysisPath);
  assert.equal(routes.get('/player/census.wasm'),censusPath);
  assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
  assert.equal(routes.get('/player/marker.js'),'test/gpr-traffic/emit.js');
  for (const path of loadInputs) assert.equal(routes.get('/player/'+path.split('/').at(-1)),path);
  assert.equal(rewrite('/player/devices/aot-region-module.js','original'),'original');
  for (const input of [a,b])
    execFileSync(process.execPath,['--input-type=module','--check'],{input});
  const regular = new Map(inputs);
  const plain = rustRoutes(regular,'placement','batch');
  assert.doesNotMatch(plain(optimizer)+plain(translator),/loadGroupStudy|bindLoadProbe/);
  assert.ok(!regular.has('/player/load-live.js') && !regular.has('/player/marker.js'));
});

test('load selection requires an explicit audited scene D batch and no other selection', async () => {
  for (const mode of [undefined,'timing','batch','',true])
    assert.throws(() => rustRoutes(new Map(),'placementProbe',mode),/placement probe/);
  const profile = {scene:'D',loadGroup:{owners:[],targets:[]}};
  const setup = {apply:true,batch:true,explain:true,probe:'loads',data:JSON.stringify(profile)};
  for (const change of [
    {apply:false},{batch:false},{explain:false},{probe:undefined},{probe:'other'},{run:'lanes'},
    {data:'{}'},{data:JSON.stringify({...profile,scene:'A'})},
    {data:JSON.stringify({...profile,registerRun:{}})}
  ]) await assert.rejects(preparePlacement({...setup,...change}),/load group/);
});

test('unmarked load arms route the same two compilers without the marker module', {
  skip:!existsSync(inputs[0][1])
}, () => {
  assert.deepEqual(loadArms,{A:'neither',B:'first',C:'second',D:'both'});
  for (const mode of Object.values(loadArms)) {
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,'placementLoad',mode);
    const source = rewrite(optimizer);
    assert.ok(source.includes("window.loadGroupSelection.recipe,undefined,'"+mode+"')"));
    assert.ok(source.includes('window.loadSetupMs = performance.now()-loadStart;'));
    assert.equal(source.split('loadGroupStudy.lower(fragments, globalThis.placementStudy.lower(fragments))').length,2);
    assert.doesNotMatch(source,/instrumentSites|marker\.js|loadGroupStudy\.snapshot/);
    assert.ok(!routes.has('/player/marker.js'));
    assert.equal(routes.get('/player/analysis.wasm'),analysisPath);
    assert.equal(routes.get('/player/census.wasm'),censusPath);
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    execFileSync(process.execPath,['--input-type=module','--check'],{input:source});
  }
  for (const mode of [undefined,'probe','timing','toString',''])
    assert.throws(() => rustRoutes(new Map(inputs),'placementLoad',mode),/load group/);
});

test('unmarked load setup refuses all probe and mixed configuration', async () => {
  const profile = {scene:'D',loadGroup:{owners:[],targets:[]}};
  const setup = {apply:true,batch:true,loads:'both',data:JSON.stringify(profile)};
  for (const change of [
    {apply:false},{batch:false},{explain:true},{probe:'loads'},{probe:'loads',explain:true},
    {loads:'probe'},{loads:'other'},{run:'lanes'},{pair:'hits'},{returns:'copy'},
    {data:'{}'},{data:JSON.stringify({...profile,scene:'A'})},
    {data:JSON.stringify({...profile,registerRun:{}})}
  ]) await assert.rejects(preparePlacement({...setup,...change}),/load group|return|public pair/);
});

test('timing creates no counter allocation or sampling hook', () => {
  const core = {HEAPU8:new Uint8Array(new SharedArrayBuffer(16))};
  const owners = Array.from({length:10},(_,i) => 0x80000000 + 4*i);
  const recipe = {owners,targets:owners.slice(0,2).map(owner => ({owner,pc:owner}))};
  for (const mode of Object.values(loadArms)) {
    const study = bindLoadProbe(core,{}, {},recipe,undefined,mode);
    assert.ok(!('snapshot' in study));
    assert.throws(() => bindLoadProbe(core,{}, {},recipe,() => {},mode),/mode/);
  }
  assert.throws(() => bindLoadProbe(core,{}, {},recipe,undefined,'other'),/mode/);
  assert.throws(() => bindLoadProbe(core,{}, {},recipe,undefined,'probe'),/mode/);
});

test('load counters require two complete, monotone and safe six-counter windows', () => {
  const before = Array(12).fill(1), after = before.with(0,7).with(6,8).with(11,3);
  assert.deepEqual(loadDifference(before,after),[6,0,0,0,0,0,7,0,0,0,0,2]);
  for (const bad of [[],new Array(12),after.concat(1),after.with(11,0),after.with(4,-1),
    after.with(6,NaN),after.with(3,1.5),after.with(5,2**53),after.with(0,Number.MAX_SAFE_INTEGER)])
    assert.throws(() => loadDifference(before,bad),/grouped load/);
  assert.throws(() => loadDifference(before.with(5,-1),after),/grouped load/);
});
