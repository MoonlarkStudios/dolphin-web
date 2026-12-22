// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {hostComparison} from './compare-hosts.mjs';
import {endianDifference,endianHits,endianInputs,endianSelection} from './rust-regions/endian-routes.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {directWorkerPath,researchWorkerPath,rustRoutes} from './rust-regions/routes.mjs';

const ids = ['P','H','A','B','C','D'];
const probe = id => id === 'P' || id === 'H';
const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const assembler = '/player/devices/aot-region-module.js';
const inputs = [optimizer,translator,assembler].map(path => [path,pinned+path.split('/').at(-1)]);

test('one explicit endian selector owns both controls and the probe mode', async () => {
  assert.equal(endianSelection({BENCH_PUBLIC_PAIR:'timing'}),undefined);
  for (const id of ids)
    assert.deepEqual(endianSelection({BENCH_ENDIAN:id}),{id,probe:probe(id),pair:probe(id) ? 'hits' : 'timing'});
  for (const key of ['PUBLIC_PAIR','GATHER_STORE','PLACEMENT_AUDIT','PLACEMENT_PROBE','CUMULATIVE_LOAD',
    'PRIVATE_RETURN','LOAD_GROUP','REGISTER_RUN','FALLBACK_STUDY'])
    assert.throws(() => endianSelection({BENCH_ENDIAN:'A',['BENCH_'+key]:'timing'}),/endian/);
  for (const id of [undefined,null,'','hits','timing','toString','a',['P']])
    assert.throws(() => rustRoutes(new Map(),'placementEndian',id),/endian/);
  const profile = {publicPair:{entry:0x80000000}};
  const setup = {apply:true,batch:true,endian:'D',data:JSON.stringify(profile)};
  for (const change of [{apply:false},{batch:false},{explain:true},{endian:'P'},{endian:'H'},{endian:'X'},
    {probe:'loads'},{pair:'timing'},{cumulativeLoad:'A'},{returns:'copy'},{loads:'both'},{run:'scalar'},
    ...[{publicPair:undefined},{loadGroup:{}},{privateReturn:{}},{registerRun:{}}]
      .map(extra => ({data:JSON.stringify({...profile,...extra})}))])
    await assert.rejects(preparePlacement({...setup,...change}),/endian/);
});

test('the endian worker receives paired results after one batch and before FIFO assembly', {
  skip:!inputs.every(([,path]) => existsSync(path)) ||
    !existsSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm')
}, () => {
  for (const id of ids) {
    const routes = new Map(inputs), rewrite = rustRoutes(routes,'placementEndian',id);
    const a = rewrite(optimizer), b = rewrite(translator), c = rewrite(assembler);
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    assert.equal(routes.get('/player/endian.wasm'),researchWorkerPath);
    assert.ok(endianInputs.includes(routes.get('/player/endian.js')));
    assert.equal(routes.get('/player/lower.js'),'test/rust-regions/lower.js');
    assert.equal(routes.has('/player/marker.js'),probe(id));
    assert.equal(a.includes('instrumentSites'),probe(id));
    assert.equal(b.split('cumulativeEndianStudy.capture(m, f, result)').length,2);
    assert.equal(a.split('placementStudy.lower(').length,2);
    const call = 'this.assemble(globalThis.cumulativeEndianStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
    assert.equal(a.split(call).length,2);
    const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
    assert.ok(claim > 0 && claim < a.indexOf(call));
    assert.ok(a.includes("window.publicPairSelection?.mode !== '"+(probe(id) ? 'hits' : 'timing')+"'"));
    assert.ok(a.includes("bindEndian(window.EJS_emulator.Module,endianCompiler,'"+id+"',\n  "+
      (id === 'H' ? 'instrumentSites' : 'undefined')+',pairEntry)'));
    assert.ok(a.indexOf('const pairEntry = window.publicPairSelection.recipe.entry;') > 0);
    assert.ok(a.indexOf('const pairEntry =') < a.indexOf('delete window.publicPairSelection;'));
    assert.ok(a.includes("bindGather(window.EJS_emulator.Module,'timing'"));
    assert.equal(a.split('bindStores(stores);').length,2);
    assert.match(c,/stores\.resolve\(helperIndex\.get\(r\.name\)\)/);
    assert.doesNotMatch(a+b+c,/loadGroupStudy|privateReturnStudy|dispatchStudy|registerRunStudy/);
    execFileSync(process.execPath,['--input-type=module','--check'],{input:a});
    const start = a.indexOf('window.cumulativeEndianStudy = {');
    const claimed = [], lowered = [], paired = [], result = [];
    const window = {
      publicPairStudy:{capture() {},lower(x,y) {
        assert.equal(x,claimed);
        assert.equal(y,lowered);
        return paired;
      }},
      endianStudy:{lower(x) { assert.equal(x,paired); return result; }}
    };
    runInNewContext(a.slice(start,a.indexOf('\n};',start)+3),{window});
    assert.equal(window.cumulativeEndianStudy.lower(claimed,lowered),result);
  }
  const normal = new Map(inputs);
  const standard = rustRoutes(normal,'placementGather',{batch:true,mode:'timing',pair:'timing'});
  assert.doesNotMatch(standard(optimizer),/endian/i);
  assert.equal(normal.has('/player/endian.wasm'),false);
});

test('endian visits count only gameplay and all six counters must fit the host total', () => {
  const pairs = [10,1,2,3];
  assert.deepEqual(endianDifference([7,12],[7,15]),[0,3]);
  assert.equal(endianHits('P',pairs),16);
  assert.equal(endianHits('H',pairs,[4,6]),26);
  assert.throws(() => endianHits('P',pairs,[0,0]),/endian/);
  assert.throws(() => endianHits('H',pairs),/endian/);
  assert.throws(() => endianHits('D',pairs),/endian/);
  assert.throws(() => endianHits('H',pairs,[0,Number.MAX_SAFE_INTEGER]),/endian/);
  assert.throws(() => endianDifference([0,2],[5,1]),/endian/);
  for (const bad of [null,[],new Array(2),[1,-1],[0,0,0],[1,0.5],[0,2**53]]) {
    assert.throws(() => endianHits('H',pairs,bad),/endian/);
    assert.throws(() => endianDifference([0,0],bad),/endian/);
    assert.throws(() => endianDifference(bad,[2,2]),/endian/);
  }
});

test('host comparisons require the selected receipt and isolated probe channels', () => {
  const trial = {scene:'E',arm:'continue',target:'emulatorjs-worker',refill:'normal'};
  for (const id of ids) {
    const marked = probe(id);
    const prepared = {endian:{id},gather:{link:1,mode:'timing'},
      publicPair:{mode:marked ? 'hits' : 'timing',marked:marked ? 84 : 0,setupMs:2},
      placement:{applied:true,batch:{digest:'a'.repeat(64)},...(marked && {audit:{},outputTables:{}})}};
    const row = {preparation:{prepared},
      ...(marked && {rustPairCalls:[10,1,0,2],rustHits:id === 'P' ? 13 : 18}),
      ...(id === 'H' && {rustEndian:[2,3]})};
    const verify = (sample,options = {}) => hostComparison()(trial,sample,{endian:id,rustHits:marked,...options});
    // A valid channel set still has to pass the independent replay checks.
    assert.throws(() => verify(row),/Different host replay/);
    for (const options of [{rustHits:!marked},{sampled:true},{gpr:true},{loadMode:'both'},
      {returnMode:'copy'},{cumulativeLoad:'D'},{endian:undefined},{endian:'X'}])
      assert.throws(() => verify(row,options),/endian/);
    for (const corrupt of [(p,r) => r.rustHits = 1,(p,r) => r.rustGather = [],
      (p,r) => r.rustEndian = [],(p,r) => r.rustPairCalls = [0,0,0,0],
      p => delete p.endian,p => p.endian.id = id === 'B' ? 'C' : 'B',
      p => p.placement.applied = false,p => delete p.placement.batch,p => p.loadGroup = {},
      p => p.publicPair.marked = marked ? 0 : 84,p => p.publicPair.mode = 'control',
      p => p.gather.mode = 'control',p => p.rust = {},p => p.dispatchExit = {}]) {
      const bad = structuredClone(row);
      corrupt(bad.preparation.prepared,bad);
      assert.throws(() => verify(bad),/endian/);
    }
  }
});
