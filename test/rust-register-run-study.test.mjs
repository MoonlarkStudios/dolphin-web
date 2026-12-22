// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {gatherSchedule,registerRunEnvironment,returnEnvironment,scoreGather} from './rust-regions/gather-study.mjs';
import {returnSchedule,scoreReturns} from './rust-regions/return-orders.mjs';
import {hostComparison} from './compare-hosts.mjs';
import {ledger,restartOrder} from './rust-regions/placement-study.mjs';

const cpus = '8-11', design = 'registerRun';
const score = ({rows,trials},probes = false) => scoreGather(rows,trials,probes,design);

function fixture() {
  const trials = gatherSchedule(cpus,1,design,'E');
  const rows = trials.map(({scene,id,pass}) => {
    const row = {scene,id,pass,private:'private recipe'};
    if (!pass) return {...row,cpu:99999,counts:[12,10,8,0,1,2,3,id === 'H' ? 4 : 0]};
    const cpu = {A:500,B:pass*200,C:180,D:160,N:100}[id];
    const base = {...row,cpu,wallMs:24000,guestSeconds:24,speed:1,fresh:720,p99:16,slow:0};
    return id === 'N' ? base : {...base,modules:id === 'A' ? 2 : 1,entries:8,code:400,bytes:500,
      prep:id === 'C' ? 100+pass*2 : 100,registerSetupMs:id === 'D' ? 5 : 3,
      installMs:2,runtimeCompiles:0,runtimeCompileMs:0,
      maxMs:22,drops:0,uncovered:2,warmupAudioMs:1,gameplayAudioMs:1,
      rendererCpuSeconds:20,rendererRssMiB:1000,startupBackingMiB:300};
  });
  return {trials,rows};
}

test('private returns use the nested score, rotating mirrored orders without a probe clock',() => {
  const trials = i => returnSchedule(i)(cpus,1,'privateReturn','D');
  for (const [i,order] of ['ABNCD','BCADN','CDBNA','DNCAB','NADBC'].entries()) {
    const group = trials(i);
    assert.ok(group.every(t => t.scene === 'D' && t.cpus === cpus));
    assert.equal(group.map(t => t.id).join(''),order+[...order].reverse().join(''));
  }
  for (const i of [-1,0.1,5,'0']) assert.throws(() => trials(i));
  assert.throws(() => returnSchedule(0)(cpus,1,'privateReturn','E'));
  const rows = fixture().rows.slice(2).map(r => ({...r,scene:'D',returnSetupMs:1,
    code:{A:88915,B:86688,C:87067,D:87148}[r.id]}));
  const result = scoreReturns(rows,cpus,0);
  const [{mean}] = result.scenes;
  assert.equal(mean.changes.CB.code,379);
  assert.equal(mean.changes.DC.code,81);
  assert.equal(mean.changes.DB.code,460);
  assert.equal(mean.cpuChangePercent.CB,-32.5);
  assert.equal(mean.nativeMultiples.D,1.6);
  assert.doesNotMatch(JSON.stringify(result),/private|interaction|registerSetupMs/);
  assert.throws(() => scoreReturns(rows,cpus,1));
  assert.throws(() => scoreReturns(rows.slice(1),cpus,0));
  delete rows[0].returnSetupMs;
  assert.throws(() => scoreReturns(rows,cpus,0));
});

test('unmarked private return arms clear inherited probes and require the matching host mode',() => {
  const parent = {BENCH_CPU:'1',BENCH_PLACEMENT_BATCH:'1',BENCH_GATHER_STORE:'timing',
    BENCH_PLACEMENT_PROBE:'returns',BENCH_PLACEMENT_AUDIT:'1',BENCH_REGISTER_RUN:'scalar'};
  for (const trial of returnSchedule(0)(cpus,1,'privateReturn','D').slice(0,5)) {
    const mode = {A:'cpp',B:'original',C:'copy',D:'budget'}[trial.id];
    if (!mode) {
      assert.throws(() => returnEnvironment(trial,[],'profile'));
      continue;
    }
    const env = returnEnvironment(trial,['disc','state'],'profile',parent);
    assert.equal(env.BENCH_PRIVATE_RETURN,mode);
    assert.equal(env.BENCH_PLACEMENT,'weighted');
    assert.equal(env.BENCH_PLACEMENT_BATCH,trial.id === 'A' ? undefined : '1');
    assert.equal(env.BENCH_VARIANT,'region-continue');
    for (const k of Object.keys(parent)) if (k !== 'BENCH_PLACEMENT_BATCH') assert.ok(!(k in env));
    const row = {preparation:{prepared:{privateReturn:{mode}}}};
    const compare = (options,change) => hostComparison()(trial,{...row,...change},options);
    assert.throws(() => compare(),/separate evidence/);
    for (const change of [{sampled:true},{gpr:true},{rustHits:true},{returnMode:'probe'}])
      assert.throws(() => compare({returnMode:mode,...change}),/private return timing/);
    assert.throws(() => compare({returnMode:mode},{rustHits:1}),/private return timing/);
    assert.throws(() => compare({returnMode:mode}),/Different host replay/);
  }
});

test('register CLI resolves the selector before reporting missing private ledgers',t => {
  // Launch the entry point in a fresh process. Importing the CLI first in
  // the test runner would mask a cycle through the dispatch selector.
  const root = mkdtempSync(join(tmpdir(),'register-cli-private-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const script = fileURLToPath(new URL('./rust-regions/gather-study.mjs',import.meta.url));
  const paths = ['study','reference','dispatch','captures'].map(name => join(root,name));
  const run = spawnSync(process.execPath,[script,design,'check',...paths],{encoding:'utf8',timeout:5000});
  assert.ifError(run.error);
  assert.equal(run.signal,null);
  assert.equal(run.status,1);
  assert.equal(run.stdout,'');
  assert.match(run.stderr,/Study failed\. Expected registerRun /);
  assert.doesNotMatch(run.stderr,/unsettled|register-cli-private-|ENOENT/i);
});

test('only E with two probes then the reversed five-arm placement schedule',() => {
  const {trials} = fixture();
  assert.equal(trials.map(t => t.id).join(''),'PHABNCDDCNBA');
  assert.equal(trials.map(t => t.pass).join(''),'001111122222');
  assert.equal(new Set(trials.map(t => t.file)).size,12);
  assert.ok(trials.every(t => t.scene === 'E' && t.cpus === cpus));
  for (const scene of ['all','D','ED','EE',undefined]) assert.throws(() => gatherSchedule(cpus,1,design,scene));
  assert.throws(() => gatherSchedule(cpus,2,design,'E'));
});

test('all browser arms retain the weighted batch without gather, dispatch or inherited probes',() => {
  const modes = {P:'scalarProbe',H:'lanesProbe',A:'separate',B:'joint',C:'scalar',D:'lanes'};
  const parent = {PATH:'path',BENCH_GATHER_STORE:'probe',BENCH_DISPATCH_EXIT:'timing',
    BENCH_DISPATCH_TRAINING:'stale',BENCH_RUST_REGIONS:'hits',BENCH_PLACEMENT_AUDIT:'1',
    BENCH_REGISTER_RUN:'stale',BENCH_CPU:'1'};
  for (const [id,mode] of Object.entries(modes)) {
    const e = registerRunEnvironment({id,scene:'E'},['disc','state'],'profile',parent);
    assert.equal(e.PATH,'path');
    assert.equal(e.BENCH_REGISTER_RUN,mode);
    assert.equal(e.BENCH_PLACEMENT,'weighted');
    assert.equal(e.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(e.BENCH_PLACEMENT_PROFILE,'profile');
    assert.equal(e.BENCH_VARIANT,'region-continue');
    assert.ok(!Object.keys(e).some(k => /^BENCH_(GATHER|DISPATCH|CPU|RUST|PLACEMENT_AUDIT)/.test(k)));
  }
  for (const t of [{scene:'E',id:'N'},{scene:'A',id:'A'},{scene:'E',id:['D']}])
    assert.throws(() => registerRunEnvironment(t,[],''));
});

test('nested edits use paired changes and percentages, omitting interactions and private diagnostics',() => {
  const f = fixture(), result = score(f);
  const [{orders,mean}] = result.scenes;
  assert.deepEqual(result.aggregate.median,mean);
  assert.equal(mean.nativeMultiples.D,1.6);
  assert.equal(mean.delta.BA,-200);
  assert.equal(mean.delta.CB,-120);
  assert.equal(mean.delta.DC,-20);
  assert.equal(orders[0].delta.CB,-20);
  assert.equal(orders[1].delta.CB,-220);
  assert.equal(mean.cpuChangePercent.CB,-32.5);
  assert.equal(mean.changes.BA.modules,-1);
  assert.equal(mean.changes.CB.prep,3);
  assert.equal(mean.changes.DC.prep,-3);
  assert.equal(mean.changes.DC.registerSetupMs,2);
  assert.equal(orders[0].arms.D.registerSetupMs,5);
  assert.doesNotMatch(JSON.stringify(result),/private|recipe|interaction|"cpu":99999/);
  assert.deepEqual(score({...f,rows:f.rows.slice(0,2)},true),{probes:result.probes});
  assert.equal(result.probes.E.H[7],4);
});

test('reject invalid probe projections, missing trials and order drift',() => {
  for (const mutate of [
    f => f.rows[0].counts.pop(),
    f => f.rows[1].counts.push(0),
    f => f.rows[1].counts[0] = -1,
    f => f.rows[1].counts[3] = Number.MAX_VALUE,
    f => f.rows[1].counts[0] = 'secret',
    f => f.rows[0].counts.private = 1,
    f => delete f.rows[2].registerSetupMs,
    f => f.rows.pop(),
    f => f.rows.reverse(),
    f => { for (const a of [f.rows,f.trials]) [a[3],a[4]] = [a[4],a[3]]; }
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => score(f));
  }
});

test('resume and recover bind both retained evidence and private register run selection',t => {
  const dir = mkdtempSync(join(tmpdir(),'register-run-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const out = join(dir,'out'), copy = join(dir,'copy');
  const digest = 'a'.repeat(64), other = 'b'.repeat(64), siblings = ['8','9','10','11'];
  const registerRun = {chains:[{entries:[4,8,12],stores:true},{entries:[20,24,28],stores:false}],
    groups:[[4,8,20,24],[12,28]]};
  const E = {scene:'E',cpus,siblings,inputs:digest,planDigest:digest,builds:[digest,other],
    browser:'test',owners:[{entry:4,entries:[4]}],edges:[],registerRun};
  const current = {design,selection:'E',repetitions:1,training:digest,cpus,siblings,build:digest,profiles:{E}};
  const start = ledger(out,current,gatherSchedule);
  const {trials,rows} = fixture();
  for (let i=0;i<2;++i) start.append(trials[i],rows[i]);
  const resumed = ledger(out,current,gatherSchedule);
  assert.deepEqual(resumed.profiles.E.registerRun,registerRun);
  assert.doesNotMatch(readFileSync(join(out,'suite.json'),'utf8'),/chains|groups/);
  for (const change of [{training:other},{build:other},{profiles:{E:{...E,registerRun:{}}}}])
    assert.throws(() => ledger(out,{...current,...change},gatherSchedule),/identity/);
  for (let i=2;i<9;++i) resumed.append(trials[i],rows[i]);
  const recovered = restartOrder(copy,current,gatherSchedule,out);
  assert.deepEqual(recovered.prior,rows.slice(0,7));
  for (let i=7;i<trials.length;++i) recovered.append(trials[i],rows[i]);
  const checked = ledger(copy,undefined,gatherSchedule);
  assert.deepEqual(score({rows:checked.prior,trials:checked.trials}),score(fixture()));
});
