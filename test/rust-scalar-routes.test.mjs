// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {hostComparison} from './compare-hosts.mjs';
import {gatherSchedule,matchedComparison} from './rust-regions/gather-study.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {directWorkerPath,rustRoutes} from './rust-regions/routes.mjs';
import {scalarArm,scalarHits,scalarInputs,scalarSelection} from './rust-regions/scalar-routes.mjs';

const ids = ['P','H','A','B','C','D'];
const probe = id => id === 'P' || id === 'H';
const entry = 0x80001234;
const profile = {publicPair:{entry},owners:[{entry,cpuUs:8},{entry:entry+4,cpuUs:0},{entry:entry+8,cpuUs:5}]};
const setup = {apply:true,batch:true,scalar:'D',data:JSON.stringify(profile)};

test('scalar probes require a presenter receipt before accepting execution counts', () => {
  const [trial] = gatherSchedule('8-11',1,'scalar','A');
  const verify = matchedComparison({},{},{prior:[]},'scalar');
  assert.throws(() => verify(trial,{}),/scalar adapter/);
  assert.throws(() => verify(trial,{gpu:{adapterDigest:'legacy'}}),/adapter digest/);
});

test('one explicit scalar arm owns placement and probing', async () => {
  assert.equal(scalarSelection({BENCH_ENDIAN:'A'}),undefined);
  for (const id of ids)
    assert.deepEqual(scalarSelection({BENCH_SCALAR_RUN:id}),{id,probe:probe(id),pair:probe(id) ? 'hits' : 'timing'});
  for (const key of ['PUBLIC_PAIR','GATHER_STORE','PLACEMENT_AUDIT','PLACEMENT_PROBE','CUMULATIVE_LOAD',
    'PRIVATE_RETURN','LOAD_GROUP','REGISTER_RUN','FALLBACK_STUDY','ENDIAN','LANES','BIAS'])
    assert.throws(() => scalarSelection({BENCH_SCALAR_RUN:'A',['BENCH_'+key]:''}),/scalar/);
  for (const id of [undefined,null,'','hits','timing','toString','a',['P']])
    assert.throws(() => rustRoutes(new Map(),'placementScalar',id),/scalar/);
  for (const change of [{apply:false},{batch:false},{explain:true},{scalar:'P'},{scalar:'H'},{scalar:'X'},
    {endian:'A'},{probe:'loads'},{pair:'timing'},{cumulativeLoad:'A'},{returns:'copy'},{loads:'both'},{run:'scalar'},
    ...[{publicPair:undefined},{owners:undefined},{loadGroup:{}},{privateReturn:{}},{registerRun:{}}]
      .map(extra => ({data:JSON.stringify({...profile,...extra})}))])
    await assert.rejects(preparePlacement({...setup,...change}),/scalar/);
});

test('selection reuses the placement worker and retains only sampled primary owners', async () => {
  const window = {}, module = {};
  const imports = {
    placementBatch:() => ({}),
    BatchPipeline:class { constructor(worker) { assert.equal(worker,module); } }
  };
  const prepare = runInNewContext('('+preparePlacement.toString().replaceAll('import(','load(')+')',{
    window,load:() => imports,fetch:s => s,WebAssembly:{
      instantiateStreaming:() => ({instance:{}}),
      compileStreaming(path) {
        assert.equal(path,'/player/region-worker.wasm');
        return module;
      }
    }
  });
  await prepare(setup);
  assert.equal(window.scalarSelection.batchCompiler,module);
  assert.equal(window.scalarSelection.id,'D');
  assert.deepEqual([...window.scalarSelection.entries],[entry,entry+8]);
  assert.equal(window.publicPairSelection.mode,'timing');
  await assert.rejects(prepare(setup),/scalar/);
});

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const assembler = '/player/devices/aot-region-module.js';
const inputs = [optimizer,translator,assembler].map(path => [path,pinned+path.split('/').at(-1)]);

test('scalar owners capture the same live data, lower after public pair and assemble once with FIFO', {
  skip:!inputs.every(([,path]) => existsSync(path)) ||
    !existsSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm')
}, () => {
  for (const id of ids) {
    const routes = new Map(inputs), rewrite = rustRoutes(routes,'placementScalar',id);
    const a = rewrite(optimizer), b = rewrite(translator), c = rewrite(assembler);
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    for (const file of ['scalar-prefix.wasm','scalar-prefix.js','scalar-study.js'])
      assert.ok(scalarInputs.includes(routes.get('/player/'+file)));
    assert.equal(routes.has('/player/marker.js'),probe(id));
    assert.equal(a.includes('instrumentSites'),probe(id));
    assert.equal(b.split('cumulativeScalarStudy.capture(m, f, result)').length,2);
    const remember = 'globalThis.cumulativeScalarStudy.remember(batch[n], r);';
    assert.equal(a.split(remember).length,2);
    assert.ok(a.indexOf(remember) < a.indexOf('if (r.fragment) fragments.push(r.fragment'));
    assert.doesNotMatch(a+b,/cumulativeScalarStudy\.(continuation|assemble)\(/);
    assert.equal(a.split('placementStudy.lower(').length,2);
    const call = 'this.assemble(globalThis.cumulativeScalarStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
    assert.equal(a.split(call).length,2);
    assert.ok(a.includes("window.publicPairSelection?.mode !== '"+scalarArm(id).pair+"'"));
    assert.ok(a.includes("scalarCompiler,batchCompiler,'"+id+"',\n  "+
      (id === 'H' ? 'instrumentSites' : 'undefined')+',pairEntry,entries)'));
    assert.ok(a.includes("bindGather(window.EJS_emulator.Module,'timing'"));
    assert.match(c,/stores\.resolve\(helperIndex\.get\(r\.name\)\)/);
    assert.doesNotMatch(a+b+c,/endianStudy|loadGroupStudy|privateReturnStudy|dispatchStudy|registerRunStudy/);
    execFileSync(process.execPath,['--input-type=module','--check'],{input:a});
    const start = a.indexOf('window.cumulativeScalarStudy = {');
    const captures = [], live = [{},{},{}], claimed = [], lowered = [], paired = [], result = [];
    const window = {
      publicPairStudy:{capture(...args) { captures.push(args); },lower(x,y) {
        assert.equal(x,claimed);
        assert.equal(y,lowered);
        return paired;
      }},
      scalarStudy:{remember() {},capture(...args) { captures.push(args); },lower(x,y) {
        assert.equal(x,claimed);
        assert.equal(y,paired);
        return result;
      }}
    };
    runInNewContext(a.slice(start,a.indexOf('\n};',start)+3),{window});
    assert.equal(window.cumulativeScalarStudy.remember,window.scalarStudy.remember);
    window.cumulativeScalarStudy.capture(...live);
    assert.equal(captures.length,2);
    for (const args of captures) for (const [i,value] of live.entries()) assert.equal(args[i],value);
    assert.equal(window.cumulativeScalarStudy.lower(claimed,lowered),result);
  }
  const normal = new Map(inputs);
  const standard = rustRoutes(normal,'placementGather',{batch:true,mode:'timing',pair:'timing'});
  assert.doesNotMatch(standard(optimizer),/scalarStudy/i);
  assert.equal(normal.has('/player/scalar-prefix.wasm'),false);
});

test('H requires both families to execute, with at least one direct completion across them', () => {
  const pairs = [10,1,0,2];
  assert.equal(scalarHits('P',pairs),13);
  assert.equal(scalarHits('H',pairs,[3,0,0,2]),18);
  assert.equal(scalarHits('H',pairs,[0,3,2,0]),18);
  assert.throws(() => scalarHits('P',pairs,[0,0,0,0]),/scalar/);
  assert.throws(() => scalarHits('D',pairs),/scalar/);
  assert.throws(() => scalarHits('H',[0,1,2,3],[1,0,1,0]),/scalar/);
  for (const bad of [undefined,null,[],new Array(4),[1,-1,2,3],[1,0,0],[1,0.5,1,0],[1,0,1,2**53],
    [1,0,0,0],[0,0,2,1],[0,1,0,1],[1,0,Number.MAX_SAFE_INTEGER,0]])
    assert.throws(() => scalarHits('H',pairs,bad),/scalar/);
});

test('host comparisons reject mixed study receipts and counters on scored arms', () => {
  const trial = {scene:'E',arm:'continue',target:'emulatorjs-worker',refill:'normal'};
  for (const id of ids) {
    const marked = probe(id);
    const prepared = {scalar:{id},gather:{link:1,mode:'timing'},
      publicPair:{mode:marked ? 'hits' : 'timing',marked:marked ? 84 : 0,setupMs:2},
      placement:{applied:true,batch:{digest:'a'.repeat(64)},...(marked && {audit:{},outputTables:{}})}};
    const row = {preparation:{prepared},
      ...(marked && {rustPairCalls:[10,1,0,2],rustHits:id === 'P' ? 13 : 18}),
      ...(id === 'H' && {rustScalar:[0,3,2,0]})};
    const verify = (sample,options = {}) => hostComparison()(trial,sample,{scalar:id,rustHits:marked,...options});
    // Passing the study checks still requires independent replay evidence.
    assert.throws(() => verify(row),/Different host replay/);
    for (const options of [{rustHits:!marked},{sampled:true},{gpr:true},{loadMode:'both'},{endian:id},
      {returnMode:'copy'},{cumulativeLoad:'D'},{scalar:undefined},{scalar:'X'}])
      assert.throws(() => verify(row,options),/scalar/);
    for (const corrupt of [(p,r) => r.rustHits = 1,(p,r) => r.rustGather = undefined,
      (p,r) => r.rustScalar = [],(p,r) => r.rustPairCalls = [0,0,0,0],(p,r) => r.rustEndian = [1,2],
      p => delete p.scalar,p => p.scalar.id = id === 'B' ? 'C' : 'B',p => p.endian = {id},
      p => p.placement.applied = false,p => delete p.placement.batch,p => p.loadGroup = {},
      p => p.publicPair.marked = marked ? 0 : 84,p => p.publicPair.mode = 'control',
      p => p.gather.mode = 'control',p => p.rust = {},p => p.dispatchExit = {}]) {
      const bad = structuredClone(row);
      corrupt(bad.preparation.prepared,bad);
      assert.throws(() => verify(bad),/scalar|endian/);
    }
  }
});
