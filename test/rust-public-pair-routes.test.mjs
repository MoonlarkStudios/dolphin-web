// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {gatherSchedule,publicPairEnvironment,scoreGather} from './rust-regions/gather-study.mjs';
import {preparePlacement} from './rust-regions/placement-routes.mjs';
import {publicPairDifference} from './rust-regions/public-pair-routes.mjs';
import {schedule} from './rust-regions/placement-study.mjs';
import {directWorkerPath,rustRoutes} from './rust-regions/routes.mjs';

const design = 'publicPair', cpus = '8-11';
const modes = {
  A:['control','control'], B:['timing','control'], C:['control','timing'], D:['timing','timing'],
  P:['hits','control'], H:['hits','timing']
};

test('public pair marks B and D before the mirrored weighted batch comparison', () => {
  for (const selection of ['A','DB','all']) {
    const trials = gatherSchedule(cpus,1,design,selection);
    const scenes = selection === 'all' ? 'AEBCD' : selection;
    const prefix = trials.slice(0,2*scenes.length);
    assert.deepEqual(prefix.map(t => t.scene+t.id),[...scenes].flatMap(s => [s+'P',s+'H']));
    assert.ok(prefix.every(t => t.pass === 0 && t.target === 'emulatorjs-worker' && t.cpus === cpus));
    assert.deepEqual(trials.slice(prefix.length),schedule(cpus,selection,'factorial'));
    assert.equal(new Set(trials.map(t => t.file)).size,12*scenes.length);
  }
  assert.throws(() => gatherSchedule(cpus,2,design,'A'));
  assert.throws(() => gatherSchedule(cpus,1,design,'AA'));
});

test('public pair isolates the public owner and gather switches from inherited diagnostics', () => {
  const parent = {PATH:'path',BENCH_PUBLIC_PAIR:'stale',BENCH_GATHER_STORE:'probe',
    BENCH_RUST_REGIONS:'hits',BENCH_CPU:'1',BENCH_PLACEMENT_AUDIT:'1',BENCH_REGISTER_RUN:'scalar',
    BENCH_PLACEMENT_PROBE:'loads',BENCH_DISPATCH_EXIT:'timing',BENCH_DISPATCH_TRAINING:'stale'};
  for (const [id,[pair,gather]] of Object.entries(modes)) {
    const e = publicPairEnvironment({id,scene:'C'},['disc','state'],'profile',parent);
    assert.equal(e.PATH,'path');
    assert.equal(e.BENCH_PUBLIC_PAIR,pair);
    assert.equal(e.BENCH_GATHER_STORE,gather);
    assert.equal(e.BENCH_VARIANT,'region-continue');
    assert.equal(e.BENCH_PLACEMENT,'weighted');
    assert.equal(e.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(e.BENCH_PLACEMENT_PROFILE,'profile');
    assert.equal(e.BENCH_GPR_PLAN,'1');
    const extra = /^BENCH_(RUST|CPU|PLACEMENT_AUDIT|PLACEMENT_PROBE|REGISTER|DISPATCH)/;
    assert.ok(!Object.keys(e).some(k => extra.test(k)));
  }
  for (const trial of [{scene:'C',id:'N'},{scene:'../A',id:'A'}])
    assert.throws(() => publicPairEnvironment(trial,[],'profile'));
});

const pinned = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
const assembler = '/player/devices/aot-region-module.js';
const inputs = [optimizer,translator,assembler].map(path => [path,pinned+path.split('/').at(-1)]);

test('one live capture and one final paired substitution compose with the audited gather assembler', {
  skip:!inputs.every(([,file]) => existsSync(file)) ||
    !existsSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm')
}, () => {
  for (const [pair,mode] of Object.values(modes)) {
    const routes = new Map(inputs);
    const rewrite = rustRoutes(routes,'placementGather',{batch:true,mode,pair});
    const a = rewrite(optimizer), b = rewrite(translator), c = rewrite(assembler);
    const claim = a.indexOf('placementStudy.capture(unit,result,fragments)');
    const call = 'this.assemble(globalThis.publicPairStudy.lower(fragments, globalThis.placementStudy.lower(fragments)))';
    assert.ok(claim > 0 && claim < a.indexOf(call));
    assert.equal(a.split(call).length,2);
    assert.equal(a.split('placementStudy.lower(').length,2);
    assert.equal(b.split('publicPairStudy.capture(m, f, result)').length,2);
    assert.ok(b.includes('placementStudy.continuation('));
    assert.ok(a.includes("window.publicPairSelection?.mode !== '"+pair+"'"));
    assert.ok(a.includes("bindGather(window.EJS_emulator.Module,'"+mode+"'"));
    assert.match(a,/window\.publicPairStudy = bindPublicPair/);
    assert.match(a,/delete window\.publicPairSelection/);
    assert.equal(a.split('bindStores(stores);').length,2);
    assert.match(c,/stores\.resolve\(helperIndex\.get\(r\.name\)\)/);
    assert.doesNotMatch(a+b+c,/dispatchStudy|registerRunStudy|loadGroupStudy/);
    assert.equal(routes.get('/player/region-worker.wasm'),directWorkerPath);
    assert.equal(routes.get('/player/public-pair.js'),'test/rust-regions/public-pair.js');
    assert.match(routes.get('/player/public-pair.wasm'),/\/paired_worker\.wasm$/);
    assert.equal(routes.has('/player/marker.js'),pair === 'hits');
    assert.equal(a.includes('instrumentSites'),pair === 'hits');
    // Both setups share the optimizer scope. Catch duplicate imports and bindings.
    if (mode === 'control') for (const input of [a,b,c])
      execFileSync(process.execPath,['--input-type=module','--check'],{input});
  }
  const regular = new Map(inputs);
  const gather = rustRoutes(regular,'placementGather',{batch:true,mode:'timing'});
  assert.doesNotMatch(gather(optimizer)+gather(translator),/publicPairStudy/);
  assert.ok(!regular.has('/player/public-pair.wasm') && !regular.has('/player/marker.js'));
});

test('public pair rejects missing batch, dispatch and gather instrumentation', () => {
  const pass = {batch:true,mode:'control',pair:'timing'};
  for (const change of [{batch:false},{mode:'hits'},{mode:'probe'},{pair:'invalid'},
    {exit:{mode:'control',recipe:[]}}])
    assert.throws(() => rustRoutes(new Map(inputs),'placementGather',{...pass,...change}),/public pair/);
});

test('placement rejects missing or conflicting public selections before loading workers', async () => {
  const profile = {scene:'C',publicPair:{}};
  const setup = {apply:true,batch:true,explain:true,pair:'hits',data:JSON.stringify(profile)};
  for (const change of [{apply:false},{batch:false},{pair:undefined},{pair:'unknown'},
    {pair:'timing'},{explain:false},{probe:'loads'},{run:'scalar'},{data:'{}'},
    {data:JSON.stringify({...profile,registerRun:{}})},{data:JSON.stringify({...profile,loadGroup:{}})}])
    await assert.rejects(preparePlacement({...setup,...change}),/public pair/);
});

test('paired counters require four complete, monotone and safe deltas', () => {
  const before = [6,2,0,1], after = [14,2,1,3];
  assert.deepEqual(publicPairDifference(before,after),[8,0,1,2]);
  for (const bad of [[],new Array(4),after.concat(0),after.with(1,1),after.with(2,0.5),
    after.with(3,NaN),after.with(0,2**53)]) assert.throws(() => publicPairDifference(before,bad));
  assert.throws(() => publicPairDifference(before.with(1,-1),after));
});

function fixture() {
  const trials = gatherSchedule(cpus,1,design,'all');
  const rows = trials.map(({scene,id,pass}) => {
    const row = {scene,id,pass,private:'private recipe'};
    if (!pass) return {...row,cpu:99999,counts:[id === 'P' ? 20 : 30,2,1,0]};
    const cpu = {A:500,B:400,C:450,D:300,N:100*pass}[id];
    const base = {...row,cpu,wallMs:24000,guestSeconds:24,speed:1,fresh:720,p99:16,slow:0};
    return id === 'N' ? base : {...base,modules:2,entries:8,code:400,bytes:500,
      prep:100,pairSetupMs:scene.charCodeAt(0)-64+pass+(id === 'D' ? 5 : 0),
      installMs:2,runtimeCompiles:0,runtimeCompileMs:0,maxMs:22,drops:0,uncovered:2,
      warmupAudioMs:1,gameplayAudioMs:1,rendererCpuSeconds:20,rendererRssMiB:1000,startupBackingMiB:300};
  });
  return {rows,trials};
}

test('score labels the two factorial contrasts and keeps marked clocks outside all five scores', () => {
  const {rows,trials} = fixture();
  const result = scoreGather(rows,trials,false,design);
  assert.deepEqual(scoreGather(rows.slice(0,10),trials,true,design),{probes:result.probes});
  assert.deepEqual(result.probes.D,{P:[20,2,1,0],H:[30,2,1,0]});
  assert.equal(result.aggregate.sceneCount,5);
  assert.equal(result.aggregate.median.nativeMultiples.D,2.25);
  const check = ({interaction,delta}) => {
    assert.deepEqual(delta,{DA:-200,DB:-100,DC:-150,BA:-100,CA:-50});
    assert.equal(interaction.delta,-50);
    assert.ok(Math.abs(interaction.publicPairPoints+40/3) < 1e-10);
    assert.ok(Math.abs(interaction.gatherPoints+15) < 1e-10);
  };
  check(result.aggregate.median);
  for (const {scene,orders,mean} of result.scenes) {
    check(mean);
    for (const order of orders) {
      check(order);
      assert.equal(order.arms.D.pairSetupMs,scene.charCodeAt(0)-64+order.pass+5);
    }
  }
  assert.doesNotMatch(JSON.stringify(result),/private|recipe|"cpu":99999|batchPoints|groupingPoints/);
});

test('score rejects malformed counters, missing setup and reordered or incomplete evidence', () => {
  for (const edit of [
    rows => rows[0].counts.pop(),
    rows => rows[1].counts.push(2),
    rows => rows[0].counts[3] = -1,
    rows => rows[1].counts[0] = Number.MAX_VALUE,
    rows => rows[1].counts.private = 1,
    rows => delete rows[10].pairSetupMs,
    rows => rows[11].pairSetupMs = NaN,
    rows => rows.pop(),
    rows => rows.reverse()
  ]) {
    const {rows,trials} = fixture();
    edit(rows);
    assert.throws(() => scoreGather(rows,trials,false,design));
  }
});
