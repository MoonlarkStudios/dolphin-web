// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {resolve} from 'node:path';
import {dualEvidence} from './rust-regions/dual-evidence.mjs';
import {dualArm,dualSelection,dualHits} from './rust-regions/dual-dispatch.mjs';
import {selectDispatch} from './rust-regions/dispatch-evidence.mjs';
import {dispatchRecipe} from './rust-regions/dispatch-exit.js';
import {dispatchRepeat,dualEnvironment,gatherSchedule,scoreGather} from './rust-regions/gather-study.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const empty = hash([]);
const train = [[4,100000,0,90000,16,9000,1000],[8,100001,0,42000,44,48001,10000],
  [12,100000,32,45000,0,45000,10000],[16,99999,16,99999,0,0,0],[20,0,0,0,0,0,0]];
const recipe = [[4,0],[8,44,0],[12,0,32]];
const verify = [[4,300,0,290,0,0,10],[8,250,0,100,0,149,1],[12,0,0,0,0,0,0]];

test('use one destination when sufficient, otherwise admit two at the same inclusive threshold',() => {
  assert.deepEqual(selectDispatch(train),[[4,0]]);
  assert.deepEqual(selectDispatch(train,true),recipe);
  assert.deepEqual(selectDispatch([[0,100001,0,45000,4,45000,10001]],true),[]);
  assert.deepEqual(selectDispatch([[0,100001,0xffffffff,45001,0,45000,10000]],true),[[0,0xffffffff,0]]);
  assert.deepEqual(dispatchRecipe('verify',recipe),recipe);
  for (const rows of [[[0,1,1]],[[2,3,4]],[[0,1,-1]],[[0,2,2**32]],[[0,3,4,5]],[[8,0],[4,0,1]],
    [[0,4],[0,1,2]],[[4,0,,]]]) assert.throws(() => dispatchRecipe('timing',rows));
  for (const mode of ['control','train','verify'])
    assert.throws(() => dispatchRecipe(mode,[],'single'));
  assert.throws(() => dispatchRecipe('timing',recipe,'other'));
});

test('pin weighted batch, isolate settings and require an independent training record per scene',() => {
  const trials = gatherSchedule('8-11',1,'dualDispatch','DBCEA');
  assert.equal(trials.length,60);
  const stale = {BENCH_GATHER_STORE:'hits',BENCH_PLACEMENT_AUDIT:'1',BENCH_DISPATCH_TRAINING:'old'};
  for (const t of trials.filter(t => t.id !== 'N')) {
    const env = dualEnvironment(t,['disc','state'],'out/profile',stale);
    const arm = dualSelection(env);
    assert.equal(arm.id,t.id);
    assert.equal(arm.probe,t.pass === 0);
    assert.equal(arm.pair,t.pass ? 'timing' : 'hits');
    assert.equal(arm.selection,({B:'single',C:'double'})[t.id] ?? 'all');
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_DISPATCH_TRAINING,t.id === 'P' ? undefined : resolve('out',t.scene+'-0-P.json'));
    for (const k of ['PUBLIC_PAIR','GATHER_STORE','SCALAR_RUN','DISPATCH_EXIT','PLACEMENT_AUDIT'])
      assert.throws(() => dualSelection({...env,['BENCH_'+k]:'other'}));
  }
  assert.throws(() => dualSelection({BENCH_DUAL_DISPATCH:'H'}));
  assert.throws(() => dualSelection({BENCH_DUAL_DISPATCH:'P',BENCH_DISPATCH_TRAINING:'stale'}));
  assert.throws(() => dualEnvironment({scene:'../A',id:'C'},[],'out'));
  assert.throws(() => dualHits([2,3,4,5],[[4,1,0,0,0,0,0]]));
});

test('distinguish a policy replication from an identical installed candidate after retraining',() => {
  const capture = scenes => ({trials:[...scenes].map(scene => ({scene,id:'H'})),
    prior:[...scenes].map(scene => ({preparation:{prepared:{dispatchExit:{
      recipe:hash(scene),candidate:hash([scene]),subsets:{single:hash([1,scene]),double:hash([2,scene])}
    }}}}))});
  const a = capture('AEBCD'), b = capture('DBCEA');
  assert.deepEqual(dispatchRepeat(a,b),{comparison:'same-guards',changed:[]});
  b.prior[0].preparation.prepared.dispatchExit.subsets.double = empty;
  assert.deepEqual(dispatchRepeat(a,b),{comparison:'policy',changed:['D']});
});

const source = process.env.DOLPHIN_SOURCE ?? 'vendor/wasm-dolphin';
const devices = ['aot-optimizer.js','aot-orchestrator.js','aot-region-module.js']
  .map(file => ['/player/devices/'+file,source+'/src/'+file]);
test('compose the three binders once on the audited analysis link', {
  skip:!devices.every(([,f]) => existsSync(f)) ||
    !existsSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm')
},() => {
  for (const arm of 'PHABCD') {
    const {mode,pair,selection,probe} = dualArm(arm);
    const exit = {arm,mode,selection,recipe:arm === 'P' ? [] : recipe};
    const routes = new Map(devices);
    const settings = {batch:true,mode:'timing',pair,exit};
    const rewrite = rustRoutes(routes,'placementGather',settings);
    const [optimizer,translator,assembler] = devices.map(([k]) => rewrite(k));
    for (const code of [optimizer,translator,assembler])
      execFileSync(process.execPath,['--input-type=module','--check'],{input:code});
    for (const hook of ['bindExits(exitStudy)','bindStores(stores)','publicPairStudy.lower('])
      assert.equal(optimizer.split(hook).length,2);
    assert.equal(assembler.split('exits.patch(').length,2);
    assert.equal(assembler.split('exits.record(').length,2);
    assert.equal(routes.has('/player/marker.js'),probe);
    assert.match(routes.get('/player/dispatch-exit.wasm'),/target\/research\//);
    for (const change of [{batch:false},{mode:'control'},{pair:'control'},{exit:{...exit,mode:'bad'}}])
      assert.throws(() => rustRoutes(new Map(devices),'placementGather',{...settings,...change}));
  }
});

function fixture() {
  const digest = hash('proof'), source = hash('source'), entry = 24;
  const proof = {digest,entries:20,members:7,fragments:7,claimed:6,continuations:0,bytes:20000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:6,inputBytes:19000,outputBytes:17000};
  const regions = {entries:20,compiled:2,modules:2,total:2,refused:0,deferred:0,codeBytes:29000,bytes:33000};
  const config = {combined:true,weighted:{proof,plan,planDigest:digest,regions,batch},
    evidence:{...audit,tables},outputTables:tables};
  const run = dualEvidence({config},{entry,source});
  return (id,edit = () => {}) => {
    const {probe,mode,pair,selection} = dualArm(id);
    const single = Number('BDH'.includes(id)), double = 2*Number('CDH'.includes(id));
    const subsets = {single:hash('single'),double:hash('double')};
    const added = {P:600,H:250,A:0,B:20,C:61,D:82}[id];
    const dispatchExit = {mode,modules:2,sites:5,skipped:1,skippedSources:hash([entry]),added,roster:digest,
      sources:hash(train.map(r => r[0])),...(id === 'P' ? {recipe:empty,candidate:empty,local:0,external:0} :
        {recipe:hash(recipe),local:2,external:3,candidate:digest,subsets,guards:{single,double},
          growth:{single:20,double:61,all:id === 'H' ? 81 : 82},...(selection !== 'all' && {selection}),
          installed:id === 'A' ? empty : subsets[selection] ?? digest})};
    const growth = 400+420+(probe ? 77 : 0)+added;
    const codeBytes = regions.codeBytes+growth;
    const placement = {applied:true,plan,batch,proof:{...proof,...(probe && {tables})},
      ...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:regions.bytes+growth,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      gather:{link:1,modules:2,mode:'timing',added:400,sites:17,helpers:4,bytes:codeBytes,digest},
      publicPair:{mode:pair,input:hash('input'),output:hash('output'),source,before:600,after:1000,
        marked:probe ? 76 : 0,hintBytes:probe ? 1 : 0,setupMs:2},dispatchExit};
    const rows = id === 'P' ? train : verify;
    const pairs = [50,2,3,1];
    const row = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:2,mapped:20}},
      profile:{continuity:{source:'openal',gaps:[],gameplay:{seconds:24,uncoveredMs:0,gapsOver1Ms:0,worstGapMs:0}}},
      ...(probe && {rustPairCalls:pairs,rustDispatch:rows,rustHits:dualHits(pairs,rows)})});
    edit(row.preparation.prepared.dispatchExit,row,row.preparation.prepared);
    return run({id,pass:probe ? 0 : 1},row);
  };
}

test('require a real hit at each guard position and the paired callee in a separate launch',() => {
  const run = fixture();
  assert.throws(() => run('H'));
  assert.throws(() => run('P',d => d.skippedSources = empty));
  const p = run('P');
  assert.equal(p.singles,1);
  assert.equal(p.doubles,2);
  assert.throws(() => run('A'));
  for (const edit of [
    d => d.recipe = hash([[4,0],[8,0,44],[12,0,32]]), d => d.local++,d => d.installed = empty,
    (_,r) => r.rustDispatch[0] = [4,300,0,285,0,5,10], (_,r) => r.rustDispatch[1] = [8,250,0,100,0,0,150],
    (_,r) => r.rustDispatch[1][0] = 16, (_,r) => r.rustHits++, (_,r) => r.rustPairCalls = [0,56,0,0],
    (_,r) => r.rustOther = [], (_,r,p) => p.publicPair.source = empty
  ]) assert.throws(() => run('H',edit));
  const h = run('H');
  assert.deepEqual([h.hits,h.secondHits,h.visits,h.covered,h.direct],[539,149,550,550,50]);
  const trials = gatherSchedule('8-11',1,'dualDispatch','D');
  const prefix = [{scene:'D',pass:0,id:'P',counts:p},{scene:'D',pass:0,id:'H',counts:h}];
  assert.deepEqual(scoreGather(prefix,trials,true,'dualDispatch').probes.D,{P:p,H:h});
  h.source = 4;
  assert.throws(() => scoreGather(prefix,trials,true,'dualDispatch'));
});

test('freeze disjoint subset bytes, actual installations, growth and helper identities across orders',() => {
  const run = fixture();
  run('P');
  run('H');
  for (const edit of [
    d => d.selection = 'double',d => d.installed = d.subsets.double,d => d.guards.double++,
    d => d.growth.double += 2,d => d.added++,d => d.roster = empty,d => d.subsets.double = empty,
    (_,r) => r.rustDispatch = [], (_,r,p) => p.placement.proof.tables = {},
    (_,r) => delete r.profile.continuity.gaps,(_,r) => r.profile.continuity.gameplay.gapsOver1Ms++,
    (_,r,p) => p.gather.digest = empty,(_,r,p) => p.publicPair.input = empty
  ]) assert.throws(() => run('B',edit));
  for (const id of 'DCBAABCD') assert.equal(run(id),undefined);
  assert.throws(() => run('C',d => d.growth.all--));
  assert.throws(() => run('A',d => d.installed = d.candidate));
  assert.throws(() => run('P'));
});
