// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {endianEnvironment,gatherSchedule,independentOrders,matchedComparison,scoreGather}
  from './rust-regions/gather-study.mjs';
import {repeatedFactorial} from './rust-regions/placement-factorial.mjs';
import {ledger,restartOrder,schedule} from './rust-regions/placement-study.mjs';

const design = 'endian', cpus = '8-11';
const digest = 'a'.repeat(64), other = 'b'.repeat(64);

test('endian fixes weighted batch and uses one selector for both probes and all treatments', () => {
  const parent = {PATH:'path',BENCH_ENDIAN:'stale',BENCH_PLACEMENT_AUDIT:'1',BENCH_CPU:'1',
    BENCH_PUBLIC_PAIR:'hits',BENCH_GATHER_STORE:'timing',BENCH_DISPATCH_EXIT:'train',
    BENCH_CUMULATIVE_LOAD:'probe',BENCH_RUST_REGIONS:'hits',BENCH_REGISTER_RUN:'joint'};
  for (const id of 'PHABCD') {
    const env = endianEnvironment({scene:'B',id},['disc','state'],'recipe',parent);
    assert.equal(env.PATH,'path');
    assert.equal(env.BENCH_ENDIAN,id);
    assert.equal(env.BENCH_PLACEMENT,'weighted');
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_PLACEMENT_PROFILE,'recipe');
    assert.equal(env.BENCH_VARIANT,'region-continue');
    assert.equal(env.BENCH_GPR_PLAN,'1');
    assert.equal(env.BENCH_REFILL,'normal');
    assert.equal(env.BENCH_SCHEDULER,'1');
    for (const key of Object.keys(parent))
      if (key.startsWith('BENCH_') && key !== 'BENCH_ENDIAN') assert.ok(!(key in env));
  }
  for (const trial of [{scene:'B',id:'N'},{scene:'E',id:['A']},{scene:['C'],id:'B'},{scene:'F',id:'H'}])
    assert.throws(() => endianEnvironment(trial,[],'profile'),/endian arm/);
});

function fixture(selection = 'all') {
  const trials = gatherSchedule(cpus,1,design,selection);
  const rows = trials.map(({scene,id,pass}) => {
    const row = {scene,id,pass,private:'private recipe'};
    if (!pass) return {...row,cpu:99999,counts:id === 'P' ? [60,2,1,3] : [62,2,0,4,300,125]};
    const cpu = {A:500,B:400,C:450,D:300,N:pass*100}[id];
    const stats = {...row,cpu,wallMs:24000,guestSeconds:24,speed:1,fresh:720,p99:16,slow:0};
    return id === 'N' ? stats : {...stats,modules:8,entries:10,code:400,bytes:500,
      prep:110,pairSetupMs:pass+(id === 'B' ? 3 : 0),installMs:5,runtimeCompiles:20,
      runtimeCompileMs:2,maxMs:20,drops:0,uncovered:13,warmupAudioMs:11,gameplayAudioMs:2,
      rendererCpuSeconds:25,rendererRssMiB:800,startupBackingMiB:400};
  });
  return {rows,trials,score:() => scoreGather(rows,trials,false,design)};
}

test('endian scores two mirrored factorial orders after the direct and vector probes', () => {
  const {rows,trials,score} = fixture();
  assert.deepEqual(trials.slice(0,10).map(t => t.scene+t.id),[...'AEBCD'].flatMap(s => [s+'P',s+'H']));
  assert.deepEqual(trials.slice(10),schedule(cpus,'all','factorial'));
  const report = score();
  assert.deepEqual(scoreGather(rows.slice(0,10),trials,true,design),{probes:report.probes});
  assert.deepEqual(report.probes.B,{P:[60,2,1,3],H:[62,2,0,4,300,125]});
  assert.deepEqual(report.aggregate.median.cpu,{A:500,B:400,C:450,D:300,N:150});
  assert.equal(report.aggregate.median.nativeMultiples.D,2.25);
  assert.equal(report.aggregate.median.changes.BA.pairSetupMs,3);
  for (const row of [report.aggregate.median,...report.scenes.flatMap(s => [s.mean,...s.orders])]) {
    assert.deepEqual(row.delta,{DA:-200,DB:-100,DC:-150,BA:-100,CA:-50});
    assert.equal(row.interaction.delta,-50);
    assert.ok(Math.abs(row.interaction.loadPoints+40/3) < 1e-10);
    assert.ok(Math.abs(row.interaction.otherPoints+15) < 1e-10);
  }
  assert.doesNotMatch(JSON.stringify(report),/private|recipe|"cpu":99999|groupingPoints|batchPoints|gatherPoints/);
  const repeat = repeatedFactorial(report,fixture('EBCDA').score());
  assert.equal(repeat.aggregate.orders,20);
  assert.equal(repeat.aggregate.lower.DA,20);
  assert.equal(repeat.aggregate.median.interactionPercent,report.aggregate.median.interaction.percent);
  assert.throws(() => repeatedFactorial(report,report));
});

test('endian rejects missing, malformed, misordered and cross-arm evidence', () => {
  for (const edit of [
    rows => rows[0].counts.push(10,20),
    rows => rows[1].counts.pop(),
    rows => rows[1].counts[5] = -1,
    rows => rows[1].counts[4] = 2**53,
    rows => rows[1].counts[4] = Number.MAX_SAFE_INTEGER,
    rows => rows[1].counts[0] = 0,
    rows => rows[0].counts[1] = Number.MAX_SAFE_INTEGER,
    rows => rows[0].counts.private = 1,
    rows => delete rows[1].counts[4],
    rows => rows[3].counts = rows[0].counts,
    rows => delete rows[2].pairSetupMs,
    rows => rows[3].pairSetupMs = NaN,
    rows => rows.reverse(),
    rows => rows.pop()
  ]) {
    const {rows,score} = fixture('D');
    edit(rows);
    assert.throws(score);
  }
  assert.throws(() => gatherSchedule(cpus,2,design));
  assert.throws(() => gatherSchedule(cpus,1,design,'EE'));
});

test('endian requires adapter receipts even for the first probe and across independent repeats', () => {
  const trial = gatherSchedule(cpus,1,design,'A')[0];
  const verify = matchedComparison({},{},{prior:[]},design);
  assert.throws(() => verify(trial,{}),/endian adapter/);
  assert.throws(() => verify(trial,{gpu:{adapterDigest:'legacy'}}),/adapter digest/);
  const run = (n,adapterDigest) => ({identity:{design},prior:[
    {n,target:'desktop',data:{adapter:'test'}},{n,target:'emulatorjs-worker',gpu:{adapterDigest}}
  ]});
  independentOrders(run(1,digest),run(2,digest));
  assert.throws(() => independentOrders(run(1),run(2)),/endian adapter/);
  assert.throws(() => independentOrders(run(1,digest),run(2,other)),/browser adapter/);
});

test('endian recovery freezes the paired recipe and retains only complete orders and probes', t => {
  const dir = mkdtempSync(join(tmpdir(),'endian-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const interrupted = join(dir,'interrupted'), out = join(dir,'out');
  const siblings = ['8','9','10','11'];
  const profile = {scene:'C',cpus,siblings,inputs:digest,planDigest:digest,builds:[digest,other],
    browser:'test',owners:[{group:0,entries:[4],cpuUs:1}],edges:[],publicPair:{source:other}};
  const current = {design,selection:'C',repetitions:1,training:digest,cpus,siblings,
    build:digest,profiles:{C:profile}};
  const start = ledger(interrupted,current,gatherSchedule);
  const {rows,trials,score} = fixture('C');
  for (const [i,row] of rows.slice(0,9).entries()) start.append(trials[i],row);
  assert.throws(() => ledger(interrupted,undefined,gatherSchedule),/Incomplete/);
  const changed = {...current,profiles:{C:{...profile,publicPair:{source:digest}}}};
  assert.throws(() => restartOrder(out,changed,gatherSchedule,interrupted),/identity/);
  const resumed = restartOrder(out,current,gatherSchedule,interrupted);
  assert.deepEqual(resumed.prior,rows.slice(0,7));
  for (let i=7;i<trials.length;++i) resumed.append(trials[i],rows[i]);
  const replay = ledger(out,undefined,gatherSchedule);
  assert.deepEqual(scoreGather(replay.prior,replay.trials,false,design),score());
});
