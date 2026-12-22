// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {requiredRuntime} from '../scripts/player-package.mjs';
import {dispatchArtifact,dispatchAssets,dispatchHooks} from '../scripts/qualification/dispatch-package.mjs';
import {prepareDispatch} from '../scripts/qualification/dispatch-setup.js';
import {extra,gpu,placementFiles,planner,snapshot,worker} from '../scripts/qualification/snapshot.mjs';

const {files,build} = dispatchArtifact();
const source = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const assembler = 'aot-region-module.js';
const read = list => new Map([...list].map(([name,path]) => [name,readFileSync(path)]));

test('only the inline placement assembler accepts the pinned dispatch emitter', () => {
  assert.deepEqual(build,['-p','wasm-emitter','--example','dispatch_exit']);
  const names = [...files.keys()];
  assert.deepEqual(names.sort(),['dispatch-exit.js','dispatch-setup.js','dispatch_exit.wasm','fallback-layout.js']);
  const data = new Map(names.map(name => [name,Buffer.from('0061736d01000000','hex')]));
  assert.throws(() => dispatchAssets(new Map(),gpu,data),/ABI/);
  assert.throws(() => dispatchAssets(new Map(),gpu,data.set('recipe.json',Buffer.alloc(0))),/assets/);
  const map = '  const entryOwner = new Map();', code = '  section(out, 10, code);';
  const patched = dispatchHooks(map+code);
  assert.match(patched,/labDispatch\?\.record\(FIRST,entryOwner,code\.length\)/);
  assert.doesNotMatch(patched,/countGrowth|gather|recipe/);
  for (const text of [map,code,code+map,map+map+code,map+code+code])
    assert.throws(() => dispatchHooks(text),/dispatch hook/);
});

test('the player rejects malformed recipes before fetch and verifies the emitter digest', async t => {
  const previous = globalThis.window;
  globalThis.window = {};
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const requests = t.mock.method(globalThis,'fetch',async () => new Response('wrong'));
  const valid = {mode:'timing',recipe:[[4,8]]};
  for (const recipe of [[],new Array(1),[[1,8]],[[4,-1]],[[4,0x100000000]],[[4,8],[4,8]],[[8,4],[4,8]]])
    await assert.rejects(prepareDispatch({...valid,recipe}),/selection/);
  await assert.rejects(prepareDispatch({...valid,mode:'train'}),/selection/);
  await assert.rejects(prepareDispatch({...valid,profile:'other'}),/selection/);
  assert.equal(requests.mock.callCount(),0);
  await assert.rejects(prepareDispatch(valid),/mismatch/);
  assert.equal(requests.mock.callCount(),1);
  assert.equal(window.dispatchStudy,undefined);
});

// A synthetic fragment publishes state.npc as its indirect destination.
// The final return_call is the sole relocation. Use a two-page test heap
// with the probe record outside the emulated PowerPC state.
function fragment() {
  const flush = [32,0,32,56,54,2,0,32,0,32,56,54,2,4,32,0,32,58,54,2,240,5];
  const body = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127,
    2,64,3,64,32,0,40,2,4,33,56,...flush,32,63,32,0,40,2,160,145,5,65,0,71,113,
    4,64,65,3,15,11,32,0,18];
  return {entry:64,entries:[64],layout:0x225b3795,heapBases:[256,512],
    code:Uint8Array.of(...body,128,128,128,128,0,11,11,...flush,65,0,11),
    relocs:[{kind:'dispatch',offset:body.length}]};
}

const devices = [assembler,'aot-optimizer.js','aot-orchestrator.js'];
const ready = [...files.values(),...placementFiles.values(),...devices.map(n => source+n)].every(existsSync);
test('the lab uses one identity for unchanged control, guarded and marked assembly',
  {skip:!ready},async t => {
    const previous = globalThis.window;
    t.after(() => {
      if (previous === undefined) delete globalThis.window;
      else globalThis.window = previous;
    });
    const root = mkdtempSync(join(tmpdir(),'dispatch-lab-'));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    writeFileSync(join(root,'package.json'),'{"type":"module"}');
    const assets = new Map(requiredRuntime.map(name => [name,Buffer.from(name)]));
    for (const name of devices) assets.set(gpu+'devices/'+name,readFileSync(source+name));
    assets.set(planner,readFileSync('browser/regions.js'));
    assets.set('licenses/example.txt',Buffer.from('notice'));
    assets.set('sources.json',Buffer.from('{}'));
    const additions = new Map([[worker,Buffer.from('batch')]]);
    for (const name of ['adapter.js','pipeline.js','lower.js','relocations.js','swap.js'])
      additions.set(extra+name,Buffer.from(name));
    const placement = read(placementFiles), exits = read(files);
    const stage = (out,add,plan) => snapshot(out,assets,add,plan,undefined,undefined,exits);
    assert.throws(() => stage(root,additions,false),/asset scope/);
    assert.throws(() => stage(root,new Map(additions).set(extra+'assembly.js',Buffer.alloc(1)),placement),/asset scope/);
    const {assembleRegion} = await import(pathToFileURL(source+assembler));
    const options = {helpers:{},pcOffset:0,memoryPages:2};
    const original = assembleRegion([fragment()],options).bytes;
    const requests = t.mock.method(globalThis,'fetch',async url => {
      assert.match(url.pathname,/\/placement\/(region_placement|dispatch_exit)\.wasm$/);
      return new Response(readFileSync(url),{headers:{'Content-Type':'application/wasm'}});
    });
    let identity, candidate;
    for (const mode of ['control','timing','verify']) {
      // Separate player instances with identical immutable manifests.
      const out = join(root,mode), pair = stage(out,additions,placement);
      identity ??= pair.rust.manifestSha256;
      assert.equal(pair.rust.manifestSha256,identity);
      const url = path => pathToFileURL(join(out,identity,gpu,path));
      const memory = new WebAssembly.Memory({initial:2,maximum:2,shared:true});
      const core = {HEAPU8:new Uint8Array(memory.buffer),_malloc:() => 100000};
      globalThis.window = {EJS_emulator:{Module:core}};
      const setup = await import(url('placement/setup.js'));
      const lab = await import(url('devices/'+assembler));
      assert.deepEqual(lab.assembleRegion([fragment()],options).bytes,original);
      assert.equal(window.dispatchStudy,undefined);
      const data = JSON.stringify({owners:[{entry:64,entries:[64],group:0,cpuUs:1}],edges:[]});
      const exit = {mode,recipe:[[64,4]]};
      await assert.rejects(setup.preparePlacement({apply:true,data,exit}),/activation/);
      await setup.preparePlacement({apply:true,batch:true,data,exit});
      assert.equal(window.dispatchStudy,undefined);
      exit.recipe[0][1] = 8;
      const lower = setup.combinePlacement({lower:f => f,report() {}});
      setup.checkPlacement();
      const input = [fragment()];
      const member = {entry:64,ranges:[[64,72]],hash:'a'.repeat(16),sha256:'b'.repeat(64)};
      setup.labPlacement.group({id:0,functions:[member]},[[0]]);
      setup.labPlacement.capture({module:0,members:[member]},{fragments:input,refused:[]},input);
      const {bytes} = lab.assembleRegion(lower(input),options);
      const study = window.dispatchStudy;
      assert.deepEqual(Object.keys(study).sort(),['report','stableSnapshot']);
      const receipt = await study.report();
      candidate ??= receipt.candidate;
      assert.equal(receipt.candidate,candidate);
      assert.equal(receipt.mode,mode);
      assert.equal(receipt.external,1);
      assert.equal(receipt.added,bytes.length-original.length);
      if (mode === 'control') assert.deepEqual(bytes,original);
      else assert.ok(receipt.added > 0);
      const {instance} = await WebAssembly.instantiate(bytes,{env:{memory}});
      const state = new Uint32Array(memory.buffer);
      for (const pc of [4,8]) {
        state.set([64,pc]);
        assert.equal(instance.exports.f(0),0);
        assert.equal(state[0],pc);
      }
      if (mode === 'verify')
        assert.deepEqual(await study.stableSnapshot(),[[64,2,0,1,0,0,1]]);
      else await assert.rejects(study.stableSnapshot(),/timed snapshot/);
    }
    assert.equal(requests.mock.callCount(),6);
  });
