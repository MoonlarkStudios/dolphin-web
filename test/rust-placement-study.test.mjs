// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {ledger, placementEvidence, schedule, scorePlacement} from './rust-regions/placement-study.mjs';

const cpus = '8-11', siblings = ['8','9','10','11'];
const original = 'a'.repeat(64), changed = 'b'.repeat(64);
const profile = {scene:'A',cpus,siblings,inputs:original,planDigest:original,builds:[original,changed],
  browser:'test',owners:[{group:0,entries:[4,8],cpuUs:7},{group:1,entries:[20],cpuUs:3}],
  edges:[{from:4,to:20,kind:'direct',transfers:10}]};
const current = {selection:'A',cpus,siblings,build:original,profiles:{A:profile}};

test('placement interleaves and reverses original, weighted and native orders', () => {
  const trials = schedule(cpus,'all');
  assert.equal(new Set(trials.map(t => t.file)).size,30);
  assert.equal(trials.filter(t => t.id === 'A' && t.pass === 1).map(t => t.scene).join(''),'AEBCD');
  assert.equal(trials.map(t => t.id).join(''),'ABNNBANBAABN'.repeat(2)+'ABNNBA');
  assert.ok(trials.every(t => t.target === (t.id === 'N' ? 'desktop' : 'emulatorjs-worker') &&
    t.arm === 'continue' && t.refill === 'normal' && t.cpus === cpus));
  assert.throws(() => schedule('8-9','A'));
  for (const scenes of ['AA','a','F','','../A',null]) assert.throws(() => schedule(cpus,scenes));
});

test('factorial reverses each scene and balances every position and directed neighbor', () => {
  const trials = schedule(cpus,'all','factorial');
  const neighbors = new Map();
  assert.equal(new Set(trials.map(t => t.file)).size,50);
  for (const scene of 'ABCDE') {
    const orders = [1,2].map(pass => trials.filter(t => t.scene === scene && t.pass === pass).map(t => t.id));
    assert.deepEqual(orders[1],orders[0].toReversed());
    for (const order of orders) {
      assert.equal(order.toSorted().join(''),'ABCDN');
      for (const [i,id] of order.slice(1).entries()) {
        const pair = order[i]+id;
        neighbors.set(pair,(neighbors.get(pair) ?? 0)+1);
      }
    }
  }
  for (let i = 0; i < 5; ++i)
    assert.equal(trials.filter((_,j) => j%5 === i).map(t => t.id).sort().join(''),'AABBCCDDNN');
  assert.equal(neighbors.size,20);
  assert.ok([...neighbors.values()].every(n => n === 2));
  assert.throws(() => schedule(cpus,'A','unexpected'));
});

function prepared(id,noOp = false) {
  const applied = id === 'B';
  const moved = applied && !noOp;
  const plan = {digest:original,clusters:noOp ? 0 : 1,moved:noOp ? 0 : 2,cpuUs:noOp ? 0 : 10,
    gained:noOp ? 0 : 10,lost:0,indirectGained:0,indirectLost:0};
  const proof = {digest:changed,members:2,refused:0,fragments:2,continuations:0,
    claimed:2,entries:3,bytes:50,relocations:3};
  return {entries:3,modules:moved ? 1 : 2,planDigest:moved ? changed : original,bytes:moved ? 88 : 91,
    codeBytes:moved ? 73 : 76,placement:{applied,proof,plan}};
}

test('separate installed queues, same decision and post-claim evidence in either order', () => {
  for (const noOp of [true,false]) {
    const verify = placementEvidence(current.profiles);
    for (const id of 'BAAB') {
      const result = verify({scene:'A',id},prepared(id,noOp));
      assert.equal(result.clusters,noOp ? 0 : 1);
      assert.ok(!('digest' in result));
    }
    const bad = prepared('B',noOp);
    bad.planDigest = noOp ? changed : original;
    assert.throws(() => verify({scene:'A',id:'B'},bad));
  }
  for (const edit of [
    p => p.placement.applied = false, p => p.placement.plan.moved = 1,
    p => p.placement.proof.digest = original, p => p.placement.proof.claimed--,
    p => p.placement.proof.refused++, p => p.placement.proof.relocations++,
    p => p.placement.plan.gained--, p => p.placement.plan.indirectLost = 10,
    p => delete p.placement.plan.lost, p => p.placement.plan.cpuUs = 12,
    p => p.placement.plan.digest = changed, p => p.entries--, p => p.bytes++, p => p.rust = {}
  ]) {
    const verify = placementEvidence(current.profiles);
    for (const id of 'AB') verify({scene:'A',id},prepared(id));
    const p = prepared('B');
    edit(p);
    assert.throws(() => verify({scene:'A',id:'B'},p));
  }
  const p = prepared('A');
  p.planDigest = changed;
  assert.throws(() => placementEvidence(current.profiles)({scene:'A',id:'A'},p));
});

function factorial(id) {
  const lowered = id === 'C' || id === 'D';
  const data = prepared(id === 'D' ? 'B' : id === 'C' ? 'A' : id);
  data.placement.proof.bytes = 100;
  if (!lowered) return data;
  data.bytes -= 22;
  data.codeBytes -= 22;
  const stage = (pass,inputBytes,outputBytes,fields) => ({
    pass,inputBytes,outputBytes,fragments:2,changed:1,refused:1,removedLoads:0,foldedAdds:0,...fields
  });
  data.placement.batch = {digest:'c'.repeat(64),fragments:2,changed:2,refused:0,inputBytes:100,outputBytes:78,
    stages:[stage('guards',100,95,{guards:1}),stage('registers',95,85,{removedLoads:1,foldedAdds:1}),
      stage('branches',85,79,{redirected:1}),stage('repeat',79,84,{carried:0,repeats:1}),
      stage('tables',84,78,{tables:6})]};
  return data;
}

test('batch and placement independently bind their source, queue and generated output',() => {
  const compare = (ids,edit = () => {}) => {
    const verify = placementEvidence(current.profiles);
    for (const [i,id] of [...ids].entries()) {
      const row = factorial(id);
      if (i === ids.length-1) edit(row);
      verify({scene:'A',id},row);
    }
  };
  compare('ABCDDCBA');
  compare('DCBAABCD');
  for (const edit of [
    p => delete p.placement.batch, p => p.placement.applied = false,
    p => p.placement.batch.digest = original, p => p.placement.proof.digest = '0'.repeat(64),
    p => p.placement.batch.stages.reverse(), p => p.placement.batch.fragments++,
    p => p.placement.batch.matched = 2, p => p.placement.batch.inputBytes++,
    p => p.placement.batch.stages[0].outputBytes--, p => p.placement.batch.stages[3].carried++,
    p => p.modules++, p => p.bytes++, p => p.planDigest = '0'.repeat(64),
    p => { p.bytes += 22; p.codeBytes += 22; }
  ]) assert.throws(() => compare('ACBD',edit));
  assert.throws(() => compare('BDC', p => p.planDigest = changed));
  assert.throws(() => compare('DCBA', p => p.placement.batch = factorial('C').placement.batch));
});

test('score within each order before averaging even on one scene', () => {
  for (const selection of ['A','all']) {
    const rows = schedule(cpus,selection).map(({id,pass,scene}) => ({
      id,pass,scene,cpu:{A:600,B:540,N:pass*100}[id],p99:12,slow:3,uncovered:1,warmupAudioMs:1,
      gameplayAudioMs:0,drops:0,speed:1,fresh:720,prep:id === 'B' ? 45 : 39,code:45,bytes:90
    }));
    const {aggregate:a} = scorePlacement(rows,cpus,selection);
    assert.equal(a.sceneCount,selection === 'all' ? 5 : 1);
    assert.equal(a.medianNativeMultiples.control,4.5);
    assert.ok(Math.abs(a.medianNativeMultiples.weighted-4.05) < 1e-10);
    assert.equal(a.medianPairedChange.preparationMs,6);
    assert.ok(Math.abs(a.medianCpuChangePercent+10) < 1e-10);
    assert.throws(() => scorePlacement(rows.slice(1),cpus,selection));
    assert.throws(() => scorePlacement(rows.toReversed(),cpus,selection));
    rows[2].cpu = 0;
    assert.throws(() => scorePlacement(rows,cpus,selection));
  }
});

function folder(t) {
  const base = mkdtempSync(join(tmpdir(),'placement-test-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  return join(base,'out');
}

test('private study resumes only the verified prefix and requires the same training and build', t => {
  const out = folder(t);
  const first = ledger(out,current);
  assert.equal(statSync(out).mode & 0o777,0o700);
  assert.equal(statSync(first.profile('A')).mode & 0o777,0o600);
  first.append(first.trials[0],{n:0});
  assert.throws(() => ledger(out));
  assert.throws(() => ledger(out,{...current,build:changed}));
  assert.throws(() => ledger(out,{...current,profiles:{A:{...profile,inputs:changed}}}));
  const next = ledger(out,current);
  assert.deepEqual(next.prior,[{n:0}]);
  assert.throws(() => next.append(next.trials[2],{n:2}));
  for (const trial of next.trials.slice(1)) next.append(trial,{n:trial.file});
  assert.equal(ledger(out).prior.length,6);
  appendFileSync(next.profile('A'),' ');
  assert.throws(() => ledger(out,current));
});

test('a factorial prefix cannot be resumed as placement alone or vice versa', t => {
  const out = folder(t);
  const study = ledger(out,{...current,design:'factorial'});
  assert.equal(study.trials.length,10);
  study.append(study.trials[0],{id:'A'});
  assert.throws(() => ledger(out,current),/identity/);
  assert.equal(ledger(out,{...current,design:'factorial'}).prior.length,1);
});

test('reject changed rows, unsafe modes, dirty directories and reordered records', t => {
  for (const edit of [
    (out,file) => chmodSync(file,0o644),
    (out,file) => appendFileSync(file,' '),
    out => writeFileSync(join(out,'suite.next'),''),
    out => {
      const path = join(out,'suite.json');
      const contents = JSON.parse(readFileSync(path));
      contents.reports.reverse();
      writeFileSync(path,JSON.stringify(contents));
    }
  ]) {
    const out = folder(t), study = ledger(out,current);
    for (const trial of study.trials.slice(0,2)) study.append(trial,{id:trial.id});
    edit(out,join(out,study.trials[0].file));
    assert.throws(() => ledger(out,current));
  }
});
