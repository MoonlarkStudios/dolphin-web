// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import {placementInputs,preparePlacement} from './rust-regions/placement-routes.mjs';
import {privateAssembler} from './rust-regions/private-assembler.mjs';
import {returnInputs} from './rust-regions/return-routes.mjs';
import {censusPath,directWorkerPath,rustRoutes,workerPath} from './rust-regions/routes.mjs';

const devices = '/player/devices/';
const optimizer = devices+'aot-optimizer.js', translator = devices+'aot-orchestrator.js';
const assembler = devices+'aot-region-module.js';
const upstream = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const pinned = existsSync(upstream+'aot-optimizer.js') ? upstream : 'libretro-build/host-regions/devices/';
const inputs = [optimizer,translator,assembler].map(path => [path,pinned+path.slice(devices.length)]);
const skip = !existsSync(inputs[0][1]) && 'Requires the pinned optimizer or staged worker';

test('return probe links the marked group only after claiming and auditing the batch', {skip}, () => {
  const routes = new Map(inputs);
  const rewrite = rustRoutes(routes,'placementProbe','returns');
  const a = rewrite(optimizer), b = rewrite(translator), c = rewrite(assembler);
  const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
  const hook = 'privateReturnStudy.assemble(fragments,globalThis.placementStudy.lower(fragments),unit,group=>this.assemble(group))';
  const compact = a.replaceAll(/\s/g,'');
  assert.ok(claim > 0 && claim < a.indexOf('privateReturnStudy.assemble('));
  assert.equal(compact.split(hook).length,2);
  assert.equal(a.split('placementStudy.lower(').length,2);
  assert.equal(b.split('privateReturnStudy.capture(m, f, result)').length,2);
  assert.equal(a.split('privateReturnStudy.remember(batch[n], r)').length,2);
  assert.equal(b.split('privateReturnStudy.continuation(f.entry)').length,2);
  assert.ok(b.includes('placementStudy.continuation('));
  assert.match(a,/window\.privateReturnStudy = bindReturnProbe\(returnCore/);
  assert.ok(compact.includes("window.privateReturnSelection.recipe,instrumentSites,'probe')"));
  assert.match(a,/delete window\.privateReturnSelection;/);
  assert.ok(compact.includes('assembleRegion(fragments,{...coreAssembleOptions(returnCore).assemble,fragmentEntries:true}).bytes'));
  assert.equal(c,privateAssembler(readFileSync(routes.get(assembler),'utf8')));
  assert.doesNotMatch(a+b,/loadGroupStudy|registerRunStudy|publicPairStudy|gatherStudy|dispatchStudy/);
  // The optimizer already imports assembleRegion. Check the combined module
  // for duplicate bindings without loading the player or running guest code.
  for (const input of [a,b,c])
    execFileSync(process.execPath,['--input-type=module','--check'],{input});

  assert.equal(routes.get('/player/census.wasm'),censusPath);
  assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
  assert.match(routes.get('/player/private-return.wasm'),/\/examples\/private_return\.wasm$/);
  assert.equal(routes.get('/player/marker.js'),'test/gpr-traffic/emit.js');
  assert.ok(!routes.has('/player/analysis.wasm'));
  const batch = placementInputs.map(path => path === workerPath ? directWorkerPath : path);
  assert.deepEqual([...routes.values()].slice(inputs.length).sort(),[...batch,censusPath,...returnInputs].sort());
  for (const name of ['return-live','return-source','return-counters','private-return',
    'transfer-probe','transfer-markers','live-blocks','source-snapshot'])
    assert.equal(routes.get('/player/'+name+'.js'),'test/rust-regions/'+name+'.js');
});

test('only the requested unmarked variant is linked, with no instrumentation module', {skip}, () => {
  for (const mode of ['cpp','original','copy','budget']) {
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,'placementReturn',mode);
    const a = rewrite(optimizer);
    assert.ok(a.includes("window.privateReturnSelection.recipe,undefined,'"+mode+"')"));
    assert.ok(a.includes('privateReturnStudy.assemble(fragments, '+
      (mode === 'cpp' ? 'fragments' : 'globalThis.placementStudy.lower(fragments)')+', unit,'));
    assert.equal(a.split('placementStudy.lower(').length,mode === 'cpp' ? 1 : 2);
    assert.ok(!routes.has('/player/marker.js'));
    assert.doesNotMatch(a,/instrumentSites|privateReturnStudy\.snapshot/);
    execFileSync(process.execPath,['--input-type=module','--check'],{input:a});
  }
  for (const mode of [undefined,'probe','marked','timing','toString'])
    assert.throws(() => rustRoutes(new Map(inputs),'placementReturn',mode));
});

test('ordinary batch and load probes keep the public assembler and exclude the return compiler', {skip}, () => {
  for (const [mode,pass] of [['placement','batch'],['placementProbe','loads']]) {
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,mode,pass);
    assert.equal(rewrite(assembler,'original'),'original');
    assert.doesNotMatch(rewrite(optimizer)+rewrite(translator),/privateReturn|bindReturnProbe/);
    for (const file of ['private-return.wasm','return-live.js','private-return.js'])
      assert.ok(!routes.has('/player/'+file));
  }
});

test('return selection rejects other scenes, mixed profiles and unmarked placement', async () => {
  const profile = {scene:'D',privateReturn:{}};
  const setup = {apply:true,batch:true,explain:true,probe:'returns',data:JSON.stringify(profile)};
  for (const change of [
    {apply:false},{batch:false},{explain:false},{probe:undefined},{probe:'loads'},
    {run:'scalar'},{pair:'hits'},{data:'{}'},{returns:'cpp'},{returns:'copy'},
    {probe:undefined,returns:'budget'},{probe:undefined,explain:false,returns:'cpp'},
    {probe:undefined,batch:false,explain:false,returns:'original'},
    {probe:undefined,explain:false,returns:'probe'},
    ...[{scene:'B'},{loadGroup:{}},{publicPair:{}},{registerRun:{}}].map(extra =>
      ({data:JSON.stringify({...profile,...extra})}))
  ]) await assert.rejects(preparePlacement({...setup,...change}),/return|selection|placement|profile|load group|public pair/i);
});
