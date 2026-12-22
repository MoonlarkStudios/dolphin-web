// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {chainEvidence, checkHits, readRecord, schedule, scoreChain} from './rust-regions/chain-study.mjs';
import {chainDifference} from './rust-regions/chain-exit.js';
import {chainAssembler, chainRoutes, checkChainArchive, validCallChain} from './rust-regions/chain-stub.mjs';

const cpus = '8-11';
const digest = s => createHash('sha256').update(s).digest('hex');
const probe = () => ({rustHits:70,rustChain:{hit:70,miss:20,refused:10}});

test('mixed caller and exit diagnostics cannot enter a scored arm', () => {
  const allowed = new Set(['callOriginal/control/control','callMaterialized/control/control',
    'callMaterialized/control/timing','callLive/hits/control','callLive/hits/hits',
    'callLive/timing/control','callLive/timing/timing']);
  const modes = ['hits','control','timing','machine',undefined];
  for (const pass of ['callOriginal','callMaterialized','callLive','callReuse','chainStub',undefined])
    for (const mode of modes) for (const exit of modes)
      assert.equal(validCallChain(pass,mode,exit),allowed.has([pass,mode,exit].join('/')));
});

test('reject unavailable or altered chain inputs before binding a core', () => {
  assert.throws(() => checkChainArchive(undefined), /archive/);
  assert.throws(() => checkChainArchive(Buffer.from('another build')), /archive/);
  assert.throws(() => chainRoutes(new Map(),'machine'), /mode/);
  const hook = 'uleb(code, stub.length); append(stub);';
  for (const source of ['',hook,hook+hook]) assert.throws(() => chainAssembler(source), /assembler/);
});

test('each of the three exit counters must advance monotonically within a probe', () => {
  const before = {hit:2**32,miss:75,refused:10};
  const after = {hit:2**32+70,miss:95,refused:20};
  assert.deepEqual(chainDifference(before,after),probe().rustChain);
  for (const key of Object.keys(before)) {
    for (const invalid of [undefined,NaN,-1,1.25,2**53,before[key]-1])
      assert.throws(() => chainDifference(before,{...after,[key]:invalid}), /sample/);
    assert.throws(() => chainDifference({...before,[key]:-1},after), /sample/);
  }
});

test('one diagnostic before each scene, then two mirrored fresh orders', () => {
  for (const [plan,ids] of [['pilot','PABNNBA'],['repeat','PBANNAB'],['reverse','PNBAABN']]) {
    const trials = schedule(cpus,'DE',plan);
    assert.equal(trials.length,14);
    assert.equal(new Set(trials.map(t => t.file)).size,14);
    assert.equal(trials.map(t => t.id).join(''),ids.repeat(2));
    assert.ok(trials.every(t => t.cadence === (t.scene === 'D' ? 'stress' : 'half') &&
      t.cpus === cpus && t.arm === 'continue' && t.refill === 'normal' &&
      t.target === (t.id === 'N' ? 'desktop' : 'emulatorjs-worker')));
  }
  const all = schedule(cpus,'all');
  assert.equal(all.length,35);
  assert.equal(all.filter(t => t.id === 'P').map(t => t.scene).join(''),'DABEC');
  for (const selection of ['', 'F', 'EDE', '../A', undefined])
    assert.throws(() => schedule(cpus,selection));
  assert.throws(() => schedule('8-9','E'));
  assert.throws(() => schedule(cpus,'A','other'));
});

test('hits count inline successes only, positive delegated handles count as misses', () => {
  assert.deepEqual(checkHits(probe()), {...probe().rustChain,attempts:100,inlinePercent:70,successPercent:90});
  assert.equal(checkHits({rustHits:2,rustChain:{hit:2,miss:0,refused:0}}).successPercent,100);
  for (const change of [r => r.rustHits = 90, r => r.rustChain.hit = r.rustHits = 0,
    r => r.rustChain.miss = -1, r => r.rustChain.refused = 0.5, r => r.rustChain.other = 0,
    r => r.rustChain.miss = Number.MAX_SAFE_INTEGER, r => delete r.rustChain]) {
    const row = probe();
    change(row);
    assert.throws(() => checkHits(row));
  }
});

function arm(id,scene = 'D') {
  const added = {A:0,B:740,P:800}[id], modules = 2;
  const bytes = 500 + added;
  const chainStub = {mode:{A:'control',B:'timing',P:'hits'}[id],core:digest('core'),
    helper:digest('helper'),stub:digest(scene+id),modules,bytes,added};
  return [{id,scene},{chainStub,modules,bytes:bytes+40,codeBytes:bytes,compiled:modules,
    entries:20,total:modules,deferred:0,planDigest:digest(scene)},id === 'P' ? probe() : {}];
}

test('retain the original plan and queue metadata under the exact per-scene stub growth', () => {
  const verify = chainEvidence();
  for (const {id,scene} of schedule(cpus,'all')) {
    if (id !== 'N') verify(...arm(id,scene));
  }
  for (const edit of [
    p => p.planDigest = digest('other'), p => p.entries++, p => p.compiled++, p => p.modules++,
    p => p.total++, p => p.deferred++, p => p.bytes++, p => p.codeBytes++, p => p.blockInputs = {},
    p => p.rust = {}, p => p.chainStub.added++, p => p.chainStub.modules++,
    p => p.chainStub.core = digest('changed'), p => p.chainStub.helper = digest('changed'),
    p => p.chainStub.stub = digest('DP'), p => p.chainStub.stub = 'invalid', p => p.chainStub.extra = 1,
    p => p.chainStub.mode = 'hits', (_,r) => r.rustHits = 1, (_,r) => r.rustChain = probe().rustChain
  ]) {
    const check = chainEvidence(), b = arm('B');
    check(...arm('P'));
    check(...arm('A'));
    edit(b[1],b[2]);
    assert.throws(() => check(...b));
  }
});

test('bound total growth even when queue and byte deltas agree', () => {
  for (const [id,low,high] of [['A',0,0],['B',740,742],['P',784,802]]) {
    for (const n of [low-1,low,high,high+1]) {
      const check = chainEvidence();
      if (id !== 'P') check(...arm('P'));
      const [trial,p,row] = arm(id);
      p.chainStub.added = n;
      p.chainStub.bytes = p.codeBytes = 500 + n;
      p.bytes = p.codeBytes + 40;
      if (n === low || n === high) check(trial,p,row);
      else assert.throws(() => check(trial,p,row));
    }
  }
});

test('no address-dependent digest across scenes, but one core and helper throughout', () => {
  const verify = chainEvidence();
  for (const id of 'PAB') verify(...arm(id));
  const b = arm('B');
  b[1].chainStub.stub = digest('drift');
  assert.throws(() => verify(...b));
  const p = arm('P','E');
  p[1].chainStub.helper = digest('changed');
  assert.throws(() => verify(...p));
  assert.throws(() => chainEvidence()(...arm('B')));
  const check = chainEvidence();
  const bad = arm('P');
  bad[2].rustHits = 0;
  assert.throws(() => check(...bad));
  assert.throws(() => check(...arm('B')));
  check(...arm('P'));
  const sameSize = arm('P');
  sameSize[0].id = 'B';
  Object.assign(sameSize[1].chainStub,{mode:'timing',stub:digest('DB')});
  assert.throws(() => check(sameSize[0],sameSize[1],{}));
});

test('ledger binds exact bytes, position, selection, topology, input and build', () => {
  const [trial,second] = schedule(cpus,'D');
  const meta = {plan:'pilot',selection:'D',cpus,siblings:['8','9','10','11'],
    inputs:digest('inputs'),build:digest('build')};
  const bytes = Buffer.from(JSON.stringify({...meta,file:trial.file,scene:trial.scene,id:trial.id,result:probe()}));
  const manifest = {...meta,reports:[[trial.file,digest(bytes)]]};
  assert.deepEqual(readRecord(manifest,trial,0,bytes),probe());
  assert.throws(() => readRecord(manifest,second,0,bytes));
  assert.throws(() => readRecord(manifest,trial,1,bytes));
  assert.throws(() => readRecord(manifest,trial,0,Buffer.concat([bytes,Buffer.of(10)])));
  for (const key of Object.keys(meta))
    assert.throws(() => readRecord({...manifest,[key]:'changed'},trial,0,bytes));
});

function rows(selection) {
  return schedule(cpus,selection).map(({scene,id,pass}) => id === 'P' ?
    {scene,id,pass,counts:checkHits(probe())} :
    {scene,id,pass,cpu:({A:100,B:pass === 1 ? 90 : 80,N:10*pass})[id],fresh:720,
      code:id === 'B' ? 540 : 500,prep:4,p99:1,slow:0,uncovered:0,
      warmupAudioMs:0,gameplayAudioMs:0,drops:0});
}

test('pair CPU within order and reserve campaign scoring for five complete scenes', () => {
  const input = rows('E');
  const result = scoreChain(input,'E');
  assert.equal(result.campaign,undefined);
  const [e] = result.scenes;
  assert.deepEqual(e.meanRatio,{cpp:7.5,rust:6.5});
  assert.equal(e.meanDelta,-15);
  assert.equal(e.orderInteraction,-10);
  assert.deepEqual(e.orders.map(o => o.order),['ABN','NBA']);
  const full = scoreChain(rows('all'),'all');
  assert.deepEqual(full.campaign.medianNativeMultiples,e.meanRatio);
  assert.equal(full.campaign.medianPairedChange.installedBytes,40);
  for (const bad of [input.slice(1), input.with(0,input[1]), input.with(3,input[4]),
    input.with(2,{...input[2],cpu:0}), input.with(6,{...input[6],scene:'D'})])
    assert.throws(() => scoreChain(bad,'E'));
});
