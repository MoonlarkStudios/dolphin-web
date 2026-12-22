// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {hostComparison} from './compare-hosts.mjs';
import {cumulativeHits,cumulativeLoadArms} from './rust-regions/cumulative-load-routes.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {analysisPath,censusPath,directWorkerPath,rustRoutes} from './rust-regions/routes.mjs';

const modes = {
  A:['control','control','neither'],B:['timing','timing','neither'],
  C:['timing','timing','padded'],D:['timing','timing','both'],probe:['timing','hits','probe']
};
const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const assembler = '/player/devices/aot-region-module.js';
const inputs = [optimizer,translator,assembler].map(path => [path,pinned+path.split('/').at(-1)]);

test('the two disjoint edits share one batch, capture and audited assembly', {
  skip:!inputs.every(([,path]) => existsSync(path)) ||
    !existsSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm')
}, () => {
  for (const [mode,[gather,pair,load]] of Object.entries(modes)) {
    assert.deepEqual(cumulativeLoadArms[mode],{gather,pair,load});
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,'placementCumulativeLoad',mode);
    const a = rewrite(optimizer), b = rewrite(translator), c = rewrite(assembler);
    assert.equal(b.split('cumulativeLoadStudy.capture(m, f, result)').length,2);
    assert.equal(a.split('placementStudy.lower(').length,2);
    const call = 'this.assemble(globalThis.cumulativeLoadStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
    assert.equal(a.split(call).length,2);
    const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
    assert.ok(claim > 0 && claim < a.indexOf(call));
    assert.ok(a.includes("bindGather(window.EJS_emulator.Module,'"+gather+"'"));
    assert.ok(a.includes("window.publicPairSelection?.mode !== '"+pair+"'"));
    assert.ok(a.includes(load === 'probe' ? 'window.loadGroupSelection,instrumentSites)' :
      "window.loadGroupSelection.recipe,undefined,'"+load+"')"));
    assert.equal(a.split('bindStores(stores);').length,2);
    assert.match(c,/stores\.resolve\(helperIndex\.get\(r\.name\)\)/);
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    assert.equal(routes.get('/player/analysis.wasm'),analysisPath);
    assert.equal(routes.get('/player/census.wasm'),censusPath);
    assert.equal(routes.has('/player/marker.js'),mode === 'probe');
    assert.equal(a.includes('instrumentSites'),mode === 'probe');
    assert.doesNotMatch(a+b+c,/privateReturnStudy|dispatchStudy|registerRunStudy/);
    // Both owner adapters and FIFO share the optimizer's top-level bindings.
    execFileSync(process.execPath,['--input-type=module','--check'],{input:a});
  }
});

test('a joint recipe cannot leak into another study or bind overlapping owners', async () => {
  const profile = {scene:'D',publicPair:{entry:8},loadGroup:{owners:[4,12]}};
  const setup = {apply:true,batch:true,cumulativeLoad:'D',data:JSON.stringify(profile)};
  for (const mode of [undefined,'hits','padded','timing','toString',null])
    assert.throws(() => rustRoutes(new Map(),'placementCumulativeLoad',mode),/cumulative load/);
  assert.throws(() => rustRoutes(new Map(),'placementLoad','padded'),/load group/);
  for (const change of [
    {apply:false},{batch:false},{explain:true},{cumulativeLoad:'probe'},{cumulativeLoad:'X'},
    {probe:'loads'},{returns:'copy'},{pair:'timing'},{loads:'both'},{run:'scalar'},
    ...[{scene:'A'},{publicPair:undefined},{loadGroup:undefined},{publicPair:{entry:4}},
      {registerRun:{}},{privateReturn:{}}].map(extra => ({data:JSON.stringify({...profile,...extra})}))
  ]) await assert.rejects(preparePlacement({...setup,...change}),/cumulative load/);
  await assert.rejects(preparePlacement({...setup,cumulativeLoad:undefined}),/public pair/);
});

test('only a marked cumulative probe can combine the two execution channels', () => {
  const trial = {scene:'D',arm:'continue',target:'emulatorjs-worker',refill:'normal'};
  const rustLoads = [3,3,3,0,0,3,4,4,4,0,0,4], rustPairCalls = [10,3,0,1];
  assert.equal(cumulativeHits(rustLoads,rustPairCalls),21);
  for (const invalid of [[],new Array(12),rustLoads.with(0,Number.MAX_SAFE_INTEGER),rustLoads.with(1,-1)])
    assert.throws(() => cumulativeHits(invalid,rustPairCalls),/cumulative load/);
  for (const [mode,[gather,pair,load]] of Object.entries(modes)) {
    const probe = mode === 'probe';
    const prepared = {publicPair:{mode:pair,marked:probe ? 84 : 0,setupMs:1},gather:{mode:gather},
      loadGroup:{mode:load,markers:probe ? 336 : 0},loadSetupMs:2};
    const row = {preparation:{prepared},...(probe && {rustLoads,rustPairCalls,rustHits:21})};
    const verify = (sample,options = {}) => hostComparison()(trial,sample,
      {cumulativeLoad:mode,rustHits:probe,...options});
    // A matching receipt must still reach the independent host checks.
    assert.throws(() => verify(row),/Different host replay/);
    assert.throws(() => verify(row,{rustHits:!probe}),/cumulative load/);
    assert.throws(() => verify(row,{loadMode:load}),/cumulative load/);
    assert.throws(() => hostComparison()(trial,row,{rustHits:probe}),/separate evidence/);
    for (const corrupt of [r => r.rustHits = 14,r => r.rustGather = [],
      r => r.preparation.prepared.loadGroup.markers = probe ? 0 : 1,
      r => r.preparation.prepared.publicPair.mode = 'probe',
      r => r.preparation.prepared.gather.mode = 'hits']) {
      const bad = structuredClone(row);
      corrupt(bad);
      assert.throws(() => verify(bad),/cumulative load/);
    }
  }
});
