// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {appendFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {gatherEnvironment,gatherSchedule,scoreGather} from './rust-regions/gather-study.mjs';
import {ledger,restartOrder,schedule} from './rust-regions/placement-study.mjs';

const cpus = '8-11';
const probes = new Set(['P','H']);

test('gather probes form a single prefix followed by the mirrored factorial', () => {
  for (const selection of ['D','CBA','all']) {
    const trials = gatherSchedule(cpus,1,'gather',selection);
    const scenes = selection === 'all' ? 'AEBCD' : selection;
    const marked = trials.slice(0,2*scenes.length);
    assert.equal(marked.map(t => t.scene+t.id).join(''),[...scenes].map(s => s+'P'+s+'H').join(''));
    assert.ok(marked.every(t => !t.pass && t.arm === 'continue' && t.refill === 'normal' &&
      t.target === 'emulatorjs-worker' && t.cpus === cpus));
    assert.deepEqual(trials.slice(marked.length),schedule(cpus,selection,'factorial'));
    assert.equal(new Set(trials.map(t => t.file)).size,12*scenes.length);
  }
  assert.throws(() => gatherSchedule(cpus,2));
  assert.throws(() => gatherSchedule(cpus,1,'placedCalls'));
  for (const selection of ['','Q','AA','A/B']) assert.throws(() => gatherSchedule(cpus,1,'gather',selection));
});

test('every browser arm fixes grouping, discards inherited diagnostics and isolates the two factors', () => {
  const modes = {P:'probe',H:'hits',A:'control',B:'timing',C:'control',D:'timing'};
  const parent = {BENCH_RUST_REGIONS:'hits',BENCH_RUST_PASS:'batch',BENCH_PLACEMENT_BATCH:'1',
    BENCH_PLACEMENT_AUDIT:'1',BENCH_CPU:'1',BENCH_GATHER_STORE:'hits',PATH:'path'};
  for (const [id,mode] of Object.entries(modes)) {
    const e = gatherEnvironment({id},['disc','state'],'profile',parent);
    assert.equal(e.PATH,'path');
    assert.equal(e.BENCH_PLACEMENT,'weighted');
    assert.equal(e.BENCH_GATHER_STORE,mode);
    assert.equal(e.BENCH_PLACEMENT_PROFILE,'profile');
    assert.equal(e.BENCH_PLACEMENT_BATCH,'CDPH'.includes(id) ? '1' : undefined);
    assert.equal(e.BENCH_VARIANT,'region-continue');
    assert.equal(e.BENCH_SCHEDULER,'1');
    assert.equal(e.BENCH_GPR_PLAN,'1');
    assert.equal(e.BENCH_REFILL,'normal');
    assert.ok(!Object.keys(e).some(k => /^BENCH_(RUST|CPU|PLACEMENT_AUDIT)/.test(k)));
  }
  assert.throws(() => gatherEnvironment({id:'N'},[],'profile'));
});

function fixture(selection = 'A') {
  const trials = gatherSchedule(cpus,1,'gather',selection);
  const rows = trials.map(({scene,id,pass}) => {
    const common = {scene,id,pass,private:'private-row'};
    if (probes.has(id)) {
      const counts = Object.fromEntries([8,16,32].map(width => ['write_u'+width,{
        calls:10,port:9,crossing:0,append:8,burst:1,other:1,selected:id === 'H' ? 8 : 0,mismatch:0,stats:0
      }]));
      return {...common,counts,cpu:50000};
    }
    const cpu = {A:500,B:400,C:450,D:300,N:pass*100}[id];
    const stats = {...common,cpu,wallMs:24000,guestSeconds:24,speed:1,fresh:720,p99:16,slow:0};
    return id === 'N' ? stats : {...stats,modules:8,entries:10,code:400,bytes:500,
      prep:110,installMs:5,runtimeCompiles:20,runtimeCompileMs:2,maxMs:20,drops:0,uncovered:13,
      warmupAudioMs:11,gameplayAudioMs:2,rendererCpuSeconds:25,rendererRssMiB:800,startupBackingMiB:400};
  });
  return {rows,trials};
}

test('probes remain separate from native multiples, helper contrasts and installation costs', () => {
  const {rows,trials} = fixture('all');
  const score = scoreGather(rows,trials);
  assert.deepEqual(scoreGather(rows.slice(0,10),trials,true),{probes:score.probes});
  assert.equal(score.probes.B.H.write_u8.selected,8);
  assert.equal(score.probes.B.P.write_u32.selected,0);
  assert.equal(score.aggregate.sceneCount,5);
  const {median} = score.aggregate;
  assert.deepEqual(median.cpu,{A:500,B:400,C:450,D:300,N:150});
  assert.deepEqual(median.delta,{DA:-200,DB:-100,DC:-150,BA:-100,CA:-50});
  assert.equal(median.nativeMultiples.D,2.25);
  assert.equal(median.interaction.delta,-50);
  assert.ok(Math.abs(median.interaction.gatherPoints+40/3) < 1e-10);
  assert.equal(median.changes.DC.code,0);
  assert.equal(score.scenes[1].orders[1].arms.C.rendererRssMiB,800);
  assert.doesNotMatch(JSON.stringify(score),/groupingPoints|private|50000/);
});

test('reject truncated, misidentified or unbounded diagnostics and reordered timings', () => {
  for (const edit of [
    ({rows}) => rows.pop(),
    ({rows}) => rows.reverse(),
    ({rows}) => rows[0].id = 'H',
    ({rows}) => rows[0].counts.write_u32.calls = Number.MAX_VALUE,
    ({rows}) => rows[0].counts.write_u32.address = 0,
    ({rows}) => rows[0].counts.private = 'extra',
    ({rows}) => delete rows[1].counts.write_u16.mismatch,
    ({rows,trials}) => {
      for (const list of [rows,trials]) [list[2],list[3]] = [list[3],list[2]];
    }
  ]) {
    const f = fixture();
    edit(f);
    assert.throws(() => scoreGather(f.rows,f.trials));
  }
  const {rows,trials} = fixture();
  assert.throws(() => scoreGather(rows.slice(0,2),trials));
  assert.throws(() => scoreGather(rows,trials,true));
});

test('only an unchanged ledger prefix can be resumed and the final check requires every timing', t => {
  const dir = mkdtempSync(join(tmpdir(),'gather-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const out = join(dir,'out');
  const siblings = ['8','9','10','11'];
  const digest = 'a'.repeat(64), other = 'b'.repeat(64);
  const profile = {scene:'A',cpus,siblings,inputs:digest,planDigest:digest,builds:[digest,other],
    browser:'test',owners:[{group:0,entries:[4],cpuUs:1}],edges:[]};
  const current = {design:'gather',selection:'A',repetitions:1,training:digest,cpus,siblings,
    build:digest,profiles:{A:profile}};
  const start = ledger(out,current,gatherSchedule);
  const {rows,trials} = fixture();
  for (const [i,row] of rows.slice(0,2).entries()) start.append(trials[i],row);
  assert.throws(() => ledger(out,undefined,gatherSchedule),/Incomplete/);
  for (const changed of [{training:other},{build:other},{profiles:{A:{...profile,inputs:other}}}])
    assert.throws(() => ledger(out,{...current,...changed},gatherSchedule),/identity/);
  const resumed = ledger(out,current,gatherSchedule);
  assert.deepEqual(resumed.prior,rows.slice(0,2));
  const copy = join(dir,'copy');
  assert.throws(() => restartOrder(copy,current,gatherSchedule,out),/No interrupted/);
  for (let i = 2; i < trials.length-1; ++i) resumed.append(trials[i],rows[i]);
  assert.throws(() => restartOrder(out,current,gatherSchedule,out),/distinct/);
  assert.throws(() => restartOrder(copy,{...current,build:other},gatherSchedule,out),/identity/);
  const restarted = restartOrder(copy,current,gatherSchedule,out);
  assert.deepEqual(restarted.prior,rows.slice(0,7));
  assert.deepEqual(ledger(out,current,gatherSchedule).prior,rows.slice(0,-1));
  for (let i = 7; i < trials.length; ++i) restarted.append(trials[i],rows[i]);
  assert.deepEqual(ledger(copy,undefined,gatherSchedule).prior,rows);
  resumed.append(trials.at(-1),rows.at(-1));
  assert.throws(() => restartOrder(join(dir,'done'),current,gatherSchedule,out),/No interrupted/);
  const replay = ledger(out,undefined,gatherSchedule);
  assert.deepEqual(scoreGather(replay.prior,replay.trials),scoreGather(rows,trials));
  appendFileSync(join(out,trials[1].file),' ');
  assert.throws(() => ledger(out,undefined,gatherSchedule),/Changed/);
});
