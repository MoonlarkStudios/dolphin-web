// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {hostComparison} from './compare-hosts.mjs';
import {loadSnapshot} from './rust-regions/load-live.js';
import {captureIdentity,checkProbeInstallation,cumulativeCounts,loadCounts,loadInstallation,
  returnCounts,returnInstallation} from './rust-regions/load-study.mjs';
import {cumulativeLoadEnvironment} from './rust-regions/gather-study.mjs';
import {returnSchedule} from './rust-regions/return-orders.mjs';

const emission = 'a'.repeat(64);
const proof = {bytes:1000,candidate:1301,marked:1637,emission,
  sites:[150,143].map(added => ({loads:3,added,markers:168}))};
const receipt = {mode:'probe',emission,added:293,markers:304};
const counts = [3,2,2,1,1,3, 4,1,1,3,8,4];

test('combine measured load starts and paired completions once, requiring both fast paths',() => {
  const row = {rustLoads:counts,rustPairCalls:[7,2,1,3],rustHits:20};
  assert.deepEqual(cumulativeCounts(row),{groups:loadCounts(counts),pair:row.rustPairCalls});
  for (const change of [{rustHits:19},{rustHits:21},{rustHits:NaN},{rustPairCalls:[0,9,1,3]},
    {rustPairCalls:[7,2,1,3,0]},{rustLoads:[0,0,0,0,0,0,...counts.slice(6)],rustHits:17},
    {rustLoads:[...counts.slice(0,6),4,0,0,4,4,4]}])
    assert.throws(() => cumulativeCounts({...row,...change}));
});

test('cumulative load timing uses unmarked distinct arms with balanced order and fresh native',() => {
  const schedule = returnSchedule(0,'cumulativeLoad');
  const trials = schedule('8-11',1,'cumulativeLoad','D');
  assert.equal(trials.map(t => t.id).join(''),'ABNCDDCNBA');
  assert.equal(new Set(trials.map(t => t.file)).size,10);
  assert.throws(() => schedule('8-11',1,'loadGroup','D'));
  assert.throws(() => schedule('8-11',1,'cumulativeLoad','E'));
  const contaminated = {BENCH_GATHER_STORE:'hits',BENCH_PUBLIC_PAIR:'control',
    BENCH_LOAD_GROUP:'both',BENCH_PLACEMENT_PROBE:'loads',BENCH_CPU:'1'};
  const inspect = (id,scene='D') => cumulativeLoadEnvironment({id,scene},['disc','state'],'recipe',contaminated);
  for (const id of ['probe','A','B','C','D']) {
    const env = inspect(id);
    assert.equal(env.BENCH_CUMULATIVE_LOAD,id);
    assert.equal(env.BENCH_PLACEMENT,'weighted');
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_PLACEMENT_PROFILE,'recipe');
    for (const k of Object.keys(contaminated)) assert.equal(env[k],undefined);
  }
  for (const id of ['loadGroup','N','both','',null]) assert.throws(() => inspect(id));
  assert.throws(() => inspect('A','B'));
});

test('check optimizer refusals on preparation and installed mappings on the guest',() => {
  const prepared = {modules:10,entries:84,codeBytes:100,declined:0,invalid:0,stale:0};
  const regions = {installed:10,mapped:84,bytes:100};
  checkProbeInstallation(prepared,regions);
  for (const key of ['declined','invalid','stale']) {
    for (const bad of [undefined,1])
      assert.throws(() => checkProbeInstallation({...prepared,[key]:bad},regions),/live/);
    assert.throws(() => checkProbeInstallation(prepared,{...regions,[key]:1}),/live/);
  }
  for (const key of Object.keys(regions))
    assert.throws(() => checkProbeInstallation(prepared,{...regions,[key]:0}),/live/);
});

test('require a complete private return module match and report zero successful returns',() => {
  const modules = {cpp:{bytes:88915,digest:'f'.repeat(64)},
    original:{bytes:86688,digest:emission},copy:{bytes:87067,digest:'b'.repeat(64)},
    budget:{bytes:87148,digest:'c'.repeat(64)},marked:{bytes:87232,digest:'d'.repeat(64)}};
  const evidence = {mode:'probe',proof:structuredClone(modules)};
  assert.equal(returnInstallation(modules,evidence),544);
  for (const key of Object.keys(modules)) {
    const drift = structuredClone(modules);
    drift[key].digest = 'e'.repeat(64);
    assert.throws(() => returnInstallation(modules,{mode:'probe',proof:drift}),/receipt/);
    ++drift[key].bytes;
    assert.throws(() => returnInstallation(drift,{mode:'probe',proof:drift}),/modules/);
  }
  for (const change of [{mode:'timing'},{extra:true},{proof:undefined}])
    assert.throws(() => returnInstallation(modules,{...evidence,...change}),/receipt/);
  for (const change of [{other:true},{marked:null},{budget:{...modules.budget,digest:emission}}])
    assert.throws(() => returnInstallation({...modules,...change},evidence),/modules/);
  assert.deepEqual(returnCounts([10,1,7,2]),{attempts:10,capped:1,accepted:7,ordinary:2,acceptedPercent:70});
  assert.equal(returnCounts([5,1,0,4]).acceptedPercent,0);
  assert.throws(() => returnCounts([0,0,0,0]),/attempts/);
  assert.throws(() => returnCounts([10,1,7,1]),/counters/);
});

test('never score private return diagnostics or combine them with another probe',() => {
  const trial = {scene:'D',arm:'continue',target:'emulatorjs-worker',refill:'normal'};
  const privateReturn = {mode:'probe'};
  const row = {preparation:{prepared:{privateReturn}},rustHits:7,rustReturns:[7,1,4,2]};
  const reject = (value,options) => assert.throws(() => hostComparison()(trial,value,options),/separate evidence/);
  reject(row);
  reject({preparation:row.preparation});
  reject({rustReturns:row.rustReturns});
  for (const options of [{sampled:true},{gpr:true}]) reject(row,{rustHits:true,...options});
  for (const change of [{rustHits:6},{rustReturns:[7,1,4,1]},{rustReturns:[]},{rustLoads:counts},{rustChain:{}},
    {preparation:{}},{preparation:{prepared:{privateReturn,loadGroup:receipt}}}])
    reject({...row,...change},{rustHits:true});
  assert.throws(() => hostComparison()(trial,row,{rustHits:true}),/Different host replay/);
});

test('load snapshots retry a helper completing after its counter was read',() => {
  const live = [1n,0n,0n,1n,1n,0n,...Array(6).fill(0n)];
  let reads = 0;
  const result = loadSnapshot(i => {
    const n = live[i];
    if (i === 4 && !reads++) {
      live[4] = 2n;
      live[5] = 1n;
    }
    return n;
  });
  assert.equal(reads,2);
  assert.deepEqual(result,live.map(Number));
  assert.throws(() => loadSnapshot(i => i === 0 ? 1n : 0n),/snapshot drift/);
  assert.throws(() => loadSnapshot(i => i === 4 ? 2n**53n : 0n),/count/);
});

test('count successful fast loads separately from starts, original helpers and suffixes',() => {
  assert.deepEqual(loadCounts(counts),[
    {starts:3,fast:2,completedLoads:6,fallback:1,helpers:1,suffix:3},
    {starts:4,fast:1,completedLoads:3,fallback:3,helpers:8,suffix:4}
  ]);
  assert.equal(loadCounts([...counts.slice(0,6),...Array(6).fill(0)])[1].starts,0);
  for (const row of [new Array(12),[],counts.with(10,10),counts.with(4,0),counts.with(11,2),
    counts.with(8,0),counts.with(9,0),counts.with(0,-1),counts.with(1,2.5),
    [...Array(3).fill(2**52),0,0,2**52,...counts.slice(6)]])
    assert.throws(() => loadCounts(row),/Load study failed/);
});

test('bind live marker costs to the unmarked emission and exact module framing',() => {
  for (const markers of [208,304,336])
    assert.equal(loadInstallation(proof,{...receipt,markers}),301+markers);
  for (const change of [{mode:'timing'},{extra:true},{emission:'b'.repeat(64)},{added:294},
    {markers:206},{markers:209},{markers:338}])
    assert.throws(() => loadInstallation(proof,{...receipt,...change}),/markers/);
  for (const change of [{bytes:999},{candidate:1300},{marked:1636},{sites:[]},
    {sites:proof.sites.with(1,{...proof.sites[1],loads:4})}])
    assert.throws(() => loadInstallation({...proof,...change},receipt),/Load study failed/);
});

test('marked load evidence cannot enter a scored run or mix with another diagnostic',() => {
  const trial = {scene:'D',arm:'continue',target:'emulatorjs-worker',refill:'normal'};
  const row = {preparation:{prepared:{loadGroup:receipt}},rustHits:7,rustLoads:counts};
  const reject = (value,options) => assert.throws(() => hostComparison()(trial,value,options),
    /separate evidence/);
  reject(row);
  reject({preparation:row.preparation});
  reject({rustLoads:counts});
  for (const options of [{sampled:true},{gpr:true}]) reject(row,{rustHits:true,...options});
  for (const change of [{rustHits:6},{rustLoads:[]},{rustRuns:[]},{rustChain:{}},
    {preparation:{}},{preparation:{prepared:{loadGroup:receipt,gather:{mode:'control'}}}}])
    reject({...row,...change},{rustHits:true});
  // An isolated diagnostic still has to pass all the usual playback checks.
  assert.throws(() => hostComparison()(trial,row,{rustHits:true}),/Different host replay/);
});

test('bind both replay pairs and their historical inputs, rejecting duplicated captures',t => {
  const root = mkdtempSync(join(tmpdir(),'load-study-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const a = join(root,'first'), b = join(root,'repeat');
  const put = (dir,host,id) => {
    const folder = join(dir,'D-'+host);
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'replay.json'),JSON.stringify({code:id.repeat(64)}));
  };
  put(a,'browser','a');
  put(a,'transfer','b');
  put(a,'multi','c');
  put(b,'browser','d');
  put(b,'transfer','e');
  const first = captureIdentity(a,b,a,a);
  assert.throws(() => captureIdentity(a,a+'/.',a,a),/repeat/);
  put(a,'multi','f');
  assert.notEqual(captureIdentity(a,b,a,a),first);
  put(b,'transfer','b');
  assert.throws(() => captureIdentity(a,b,a,a),/repeat/);
  put(b,'transfer','e');
  put(b,'browser','a');
  assert.throws(() => captureIdentity(a,b,a,a),/repeat/);
});
