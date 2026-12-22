// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {placedEvidence,variant} from './rust-regions/placed-call-evidence.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

const source = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
test('placed callers run after grouping and ownership, before one final assembly', {
  skip:!existsSync(source+'aot-optimizer.js')
},() => {
  const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
  for (const scene of 'DE') for (const id of 'HPBLDR') {
    const {batch,mode,pass} = variant({scene,id});
    const routes = new Map([[optimizer,source+'aot-optimizer.js'],[translator,source+'aot-orchestrator.js']]);
    const route = rustRoutes(routes,'placementCall',{batch,mode,pass});
    const code = route(optimizer);
    const order = ['globalThis.placementStudy.group(m,groups);','blocks.group(m, groups);',
      'globalThis.placementStudy.capture(unit,result,fragments);','await this.assemble(blocks.rewrite('];
    for (const s of order) assert.equal(code.split(s).length,2);
    assert.ok(code.indexOf(order[0]) < code.indexOf(order[1]));
    assert.ok(code.indexOf(order[2]) < code.indexOf(order[3]));
    assert.equal(code.includes('globalThis.placementStudy.lower(fragments)'),batch);
    assert.equal(code.includes('placed:true, placedSnapshot'),true);
    assert.equal(routes.has('/player/marker.js'),!['control','timing'].includes(mode));
    assert.ok(route(translator).includes('globalThis.rustBlocks.capture(m, f, result);'));
    assert.ok(route(translator).includes('globalThis.placementStudy.continuation(f.entry,next.fragment);'));
  }
  for (const pass of [null,{pass:'parentTriple',mode:'timing',batch:true},
    {pass:'leafOriginal',mode:'control',batch:false},{pass:'parentInline',mode:'machine',batch:false}])
    assert.throws(() => rustRoutes(new Map(),'placementCall',pass),/Invalid placed call/);
});

function example(scene,droppedBytes = 0,design = 'placedCalls') {
  const save = design === 'registerSave';
  const parent = scene === 'E', edges = parent || save ? 1 : 2;
  const key = n => String(n).repeat(64);
  const tables = {digest:key(1),fres:0,frsqrte:0};
  const fragments = droppedBytes ? 7 : 6;
  const proof = {digest:key(1),members:fragments,claimed:6,fragments,entries:10,
    bytes:900+droppedBytes,relocations:5};
  const plan = {digest:key(2),moved:3};
  const batch = {digest:key(3),fragments:6,inputBytes:900,outputBytes:850};
  const outputTables = {...tables,digest:key(3)};
  const audit = {net:391};
  function expected(lowered) {
    const codeBytes = lowered ? 1100 : 1150;
    const regions = {entries:10,compiled:6,modules:2,total:6,refused:0,deferred:0,codeBytes,bytes:codeBytes+90};
    return {regions,planDigest:key(4),plan,proof,...(lowered && {batch})};
  }
  const config = {weighted:expected(true),outputTables,evidence:{...audit,tables}};
  const verify = placedEvidence({grouped:expected(false),config},key(5),
    save ? undefined : {owners:parent ? 3 : 2,edges,originalLocal:0},design);
  function replay(id,mutate = () => {}) {
    const trial = {scene,id};
    const {batch:lowered,probe,control,mode,pass} = variant(trial,design);
    const {regions,planDigest} = expected(lowered);
    const extra = parent ? 800 : 66*edges;
    const codeBytes = regions.codeBytes+(control ? 0 : extra)+(probe ? 200 : 0);
    const call = {grouped:true,placed:true,recipe:key(5),inventory:key(6),edges,local:edges,
      ...(parent && {triple:true}),...(!control && {insertion:{emission:key(7),body:key(lowered ? 8 : 9)}})};
    const inputBytes = lowered ? batch.outputBytes : batch.inputBytes;
    const p = {...regions,codeBytes,bytes:codeBytes+90,planDigest,call,invalid:0,stale:0,declined:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},
      placement:{applied:true,proof:{...proof,...(probe && {tables})},plan,...(lowered && {batch}),
        ...(probe && {audit,...(lowered && {outputTables})})},
      blockInputs:{captured:5,groups:2,fragments:6,bytes:900,digest:key(6)},
      ...(!control && {rust:{mode,pass,fragments:6,blocks:edges,inputBytes,outputBytes:inputBytes+extra,
        changed:1,refused:5,digest:key(1)}})};
    if (save) {
      if (!control) p.insertion = {...call.insertion,source:key(5)};
      delete p.call;
    }
    const marked = save ? {rustHits:102,rustSave:{hot:100,fallback:2}} : parent ? {rustHits:110,rustCall:{hot:100,second:3,continuation:100,fallback:10},
      rustParentExits:{direct:99,mismatch:0,budget:1}} :
      {rustHits:100,rustLeaf:{hot:100,flat:95,exhausted:1,nested:4}};
    const row = structuredClone({preparation:{prepared:p},guest:{regions:{installed:2,mapped:10,bytes:codeBytes}},
      ...(probe && marked)});
    mutate(row.preparation.prepared,row);
    return verify(trial,row);
  }
  return replay;
}

test('placed saves require a sampled source, two counters and identical emissions',() => {
  const run = example('D',70,'registerSave');
  for (const id of 'HP') assert.deepEqual(run(id),{hot:100,fallback:2});
  for (const id of 'BLDRRDLB') run(id);
  for (const edit of [
    p => delete p.insertion.source, p => p.insertion.source = 'e'.repeat(64),
    p => ++p.rust.changed, p => p.call = {}, (_,row) => ++row.rustHits,
    (_,row) => row.rustSave.hot = 0, (_,row) => row.rustSave.fallback = -1
  ]) assert.throws(() => example('D',70,'registerSave')('H',edit));
  assert.throws(() => run('R',p => p.insertion.body = 'e'.repeat(64)));
  assert.throws(() => run('D',p => p.insertion = {}));
  assert.throws(() => variant({scene:'E',id:'P'},'registerSave'));
});

for (const scene of 'DE') {
  test('a fully dropped fragment only contributes to the translation proof in '+scene,() => {
    const run = example(scene,70);
    for (const id of 'HPBLDR') run(id);
    assert.throws(() => example(scene,70)('H',p => p.blockInputs.bytes += 70),/block totals/);
    assert.throws(() => example(scene,70)('H',p => p.placement.proof.bytes -= 70),/byte totals/);
  });

  test('match both pre-insertion controls, emissions and probes in '+scene,() => {
    const run = example(scene);
    assert.throws(() => run('L'));
    for (const id of 'HP') assert.equal(run(id).hot,100);
    for (const id of 'BLDRRDLB') assert.equal(run(id),undefined);
    for (const edit of [
      p => delete p.call.placed, p => ++p.call.local, p => p.call.insertion.body = '0'.repeat(64),
      p => p.call.insertion.emission = 'e'.repeat(64), p => p.rust.digest = '0'.repeat(64),
      p => p.rust.mode = 'hits',p => ++p.rust.inputBytes,p => p.planDigest = '1'.repeat(64),
      p => ++p.placement.batch.outputBytes,p => ++p.placement.proof.bytes,p => ++p.bytes,
      p => ++p.blockInputs.bytes,p => ++p.modules,(_,row) => ++row.guest.regions.bytes,
      (_,row) => row.rustHits = 1
    ]) assert.throws(() => run('R',edit));
    for (const edit of [
      p => delete p.placement.outputTables,p => p.placement.audit.net++,
      p => delete p.placement.proof.tables,p => p.call.insertion.emission = 'e'.repeat(64),
      (_,row) => scene === 'D' ? row.rustLeaf.nested += 3 : row.rustParentExits.direct -= 3
    ]) {
      const probe = example(scene);
      probe('H');
      assert.throws(() => probe('P',edit));
    }
  });
}
