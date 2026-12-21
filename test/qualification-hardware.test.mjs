// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import {withContenders} from './qualification/hardware/contention.mjs';
import {nextDuty,profiles,tune,withHardware} from './qualification/hardware/index.mjs';
import {checkTask,cpuTimes,quotaCores} from './qualification/hardware/isolation.mjs';
import {accuracy,calibration,cpuPlan,throughput} from './qualification/hardware/settings.mjs';
import {installKernel} from './qualification/hardware/worker.mjs';

const siblings = n => [n,n+12].join(',');

test('all six profiles enforce distinct physical cores and explicit throughput targets', () => {
  assert.deepEqual(Object.entries(profiles).map(([name,p]) => [name,p.cores,p.target]),[
    ['reference',4,100],['midrange',4,80],['older',4,65],['budget',4,50],
    ['constrained',2,65],['stress',2,50]
  ]);
  assert.deepEqual(cpuPlan('midrange','8-11',siblings).smt,[20,21,22,23]);
  assert.deepEqual(cpuPlan('constrained','8-9',siblings).ids,[8,9]);
  assert.throws(() => cpuPlan('stress','8,20',() => '8,20'),/physical/);
  assert.throws(() => cpuPlan('reference','8-9',siblings),/number/);
  for (const mask of ['8,8','-1','9-8','9-999999','8,9,','1.5'])
    assert.throws(() => cpuPlan('stress',mask,siblings),/CPU/);
});

test('controller rejects invalid hardware before touching Chromium or starting pressure', async () => {
  const browser = {newBrowserCDPSession() {assert.fail('opened browser');}};
  await assert.rejects(withHardware(browser,'unknown','8-11',() => {}),/Unknown CPU|Linux/);
});

test('the standalone worker kernel runs a serial chain of integer operations', () => {
  const run = installKernel();
  assert.equal(run(1,1),32 << 7);
  assert.equal(run(1,2),((35 << 7) * 33 ^ 1) << 7);
});

test('calibration stays inside the observed fast and slow duty bracket', () => {
  const attempts = [{duty:0.51,percent:59},{duty:0.42,percent:73}];
  assert.ok(Math.abs(nextDuty(attempts,65)-0.465)<1e-8);
  assert.equal(nextDuty([{duty:1,percent:60}],50),1);
  assert.equal(nextDuty([{duty:0.1,percent:59}],80),0.05);
});

test('partial two-core load uses three readings for control and separate holdout',async () => {
  const triplet = (...rates) => rates.map(n => ({ms:750,iterations:n*750}));
  const readings = [triplet(100,100,100),triplet(59,65,75),triplet(63,64,65)];
  const applied = [];
  const result = await tune({triplet:() => readings.shift()},profiles.constrained,duty => applied.push(duty));
  assert.equal(result.attempts.length,1);
  assert.equal(applied.length,1);
  assert.equal(result.attempts[0].percent,65);
  assert.equal(result.attempts[0].readings.length,3);
  assert.equal(result.percent,64);
  assert.equal(readings.length,0);
});

test('calibration uses medians, keeps the held-out baseline and flags drift', () => {
  const samples = percent => [percent,percent*2,percent/2].map(n => ({iterations:n*1000,ms:750}));
  const a = calibration(samples(100),samples(51));
  const b = calibration(samples(104),samples(52));
  assert.equal(b.percent,50);
  assert.ok(accuracy(50,a,b).onTarget && accuracy(50,a,b).repeatable);
  assert.equal(accuracy(65,a,b).onTarget,false);
  assert.equal(accuracy(50,a,calibration(samples(106),samples(53))).repeatable,false);
  assert.equal(accuracy(50,a,calibration(samples(100),samples(45))).repeatable,false);
  assert.throws(() => throughput(samples(0)),/sample/);
  assert.throws(() => throughput(samples(100).slice(1)),/Incomplete/);
});

test('thread masks, background CPU and aggregate quota evidence remain separate', () => {
  const status = 'Name:\tDedicatedWorker\nState:\tR (running)\nCpus_allowed_list:\t8-11';
  assert.equal(checkTask(status,'8-11'),true);
  assert.throws(() => checkTask(status,'8-9'),/affinity/);
  assert.equal(checkTask(status.replace('R (running)','Z (zombie)'),'8-9'),false);
  const stat = 'cpu8 11 10 9 8 7 6 5 4 3 2\ncpu9 1 0 1 2 3 4 5 6 0 0';
  assert.deepEqual(cpuTimes(stat,[8,9]),{total:82,busy:62});
  assert.throws(() => cpuTimes(stat,[0]),/online/);
  assert.equal(quotaCores('max 100000'),null);
  assert.equal(quotaCores('150000 100000'),1.5);
  assert.throws(() => quotaCores('0 0'),/quota/);
});

test('the reference starts no contenders', async () => {
  const n = await withContenders({target:100,ids:[1,2,3,4]},({owners}) => owners.length);
  assert.equal(n,0);
});

test('callback failure reaps the owned child even with an idle IPC channel',
    {skip:process.platform !== 'linux',timeout:8000}, async () => {
  const status = readFileSync('/proc/self/status','utf8');
  const cpu = Number(/^Cpus_allowed_list:\s*(\d+)/m.exec(status)[1]);
  let pid;
  await assert.rejects(withContenders({target:80,ids:[cpu]},async ({owners,set}) => {
    pid = owners[0].pid;
    await set(0); // exercise IPC and cleanup without creating CPU pressure
    assert.ok(existsSync('/proc/'+pid));
    throw Error('synthetic callback failure');
  }),/synthetic callback failure/);
  assert.ok(!existsSync('/proc/'+pid));
});
