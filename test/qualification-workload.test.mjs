// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {observeWorkload,workloadPlan} from './qualification/hardware/workload.mjs';

test('plan separates selected CPUs, all online SMT siblings and the remaining CPUs',() => {
  const siblings = id => [id,id+4].join(',');
  assert.deepEqual(workloadPlan('0,2-3','0-7',siblings),
    {selected:[0,2,3],siblings:[4,6,7],other:[1,5]});
  assert.deepEqual(workloadPlan('4','4',String),{selected:[4],siblings:[],other:[]});
  for (const bad of ['','1,1','0-1,1','3-1','8','9-9999999','NaN'])
    assert.throws(() => workloadPlan(bad,'0-7',siblings));
  assert.throws(() => workloadPlan('1,3','0-3',() => '1,3'));
  assert.throws(() => workloadPlan('1','0-4',siblings));
});

// Synthetic runner and child only. Every attempted path outside these
// two processes, CPU topology and aggregate counters fails the test.
const root = 2111000000, child = root+1;
function proc(rows,override = () => {}) {
  let i = 0;
  const missing = () => { throw Object.assign(Error('private-path'),{code:'ENOENT'}); };
  function read(path) {
    const current = rows[i];
    if (!current && path === '/proc/'+root+'/stat') return missing();
    const change = override(path,i);
    if (change !== undefined) return change;
    const [total,busy,ticks,birth = 42] = current;
    if (path === '/sys/devices/system/cpu/online') return '0-2';
    if (path === '/sys/devices/system/cpu/cpu0/topology/thread_siblings_list') return '0,2';
    if (path === '/proc/stat') return [busy,total/20,total/10].map((n,id) =>
      'cpu'+id+' '+n+' 0 0 '+(total-n)+' 0 0 0 0').join('\n');
    for (const id of [root,child]) {
      const base = '/proc/'+id;
      if (path === base+'/stat') {
        const values = Array(20).fill(0);
        values[0] = 'R';
        values[1] = id === child ? root : 1;
        values[11] = id === child ? ticks : 0;
        values[19] = id === child ? birth : 11;
        return id+' (private) descriptor) '+values.join(' ');
      }
      if (path === base+'/status' && id === root) return 'Uid: 7';
      const task = base+'/task/'+id;
      if (path === task+'/status') return 'State: R\nCpus_allowed_list: '+(id === child ? '0' : '0-2');
      if (path === task+'/children') return id === root && ticks !== null ? String(child) : '';
    }
    throw Error('Unexpected read');
  }
  function list(path) {
    for (const id of [root,child]) if (path === '/proc/'+id+'/task') return [String(id)];
    throw Error('Unexpected directory');
  }
  return {read,list,uid:() => 7,now:() => 750*i,wait:async () => { ++i; }};
}

test('weighted occupancy, peaks and sustained minima keep launch boundaries separate',async () => {
  const io = proc([[100,10,null],[200,20,null],[300,90,10],[400,120,30],[600,240,70],
    [700,310,90],[800,390,120],[900,400,null],[1000,410,null]]);
  const result = await observeWorkload(root,'0',io);
  assert.equal(result.all.intervals,8);
  assert.equal(result.active.intervals,4);
  assert.equal(result.active.elapsedMs,3000);
  assert.equal(result.transitions,2);
  assert.equal(result.idle.intervals,2);
  assert.equal(result.idle.selected.sustainedThreePercent,null);
  assert.deepEqual(result.active.selected,{busyPercent:60,peakPercent:80,sustainedThreePercent:60});
  assert.deepEqual(result.active.residual,{busyPercent:38,peakPercent:50,sustainedThreePercent:40});
  assert.equal(result.active.siblings.busyPercent,10);
  assert.equal(result.active.other.busyPercent,5);
  assert.doesNotMatch(JSON.stringify(result),/private|211100|proc|pid|task|Uid/);
});

test('PID reuse and idle boundaries cannot join an active streak or debit unrelated CPU',async () => {
  const io = proc([[100,10,1],[200,50,10],[300,80,25],[400,110,1,81],[500,150,21,81]]);
  const result = await observeWorkload(root,'0',io);
  assert.equal(result.active.intervals,3);
  assert.equal(result.active.residual.sustainedThreePercent,null);
  assert.equal(result.active.overruns,0);
  assert.equal(result.transitions,1);
  assert.equal(result.idle,null);
});

test('missing accounting, incorrect parent, clock regression and absent active windows fail closed',async () => {
  const run = io => assert.rejects(observeWorkload(root,'0',io),{message:'Incomplete workload observation'});
  await run(proc([[100,10,null],[200,20,null]]));
  await run(proc([[100,10,20],[200,40,10]]));
  await run(proc([[100,10,10],[100,20,20]]));
  for (const override of [
    p => p === '/proc/stat' ? 'cpu0 0' : undefined,
    p => p === '/proc/'+root+'/status' ? 'Uid: 8' : undefined,
    p => p.endsWith('/children') ? 'invalid' : undefined,
    p => p === '/proc/'+child+'/stat' ? child+' (wrong parent) R '+Array(19).fill(0).join(' ') : undefined,
    p => { if (p.endsWith('/children')) throw Error('private-path'); },
    (p,i) => i && p.endsWith('/online') ? '0-3' : undefined
  ]) await run(proc([[100,20,1],[200,30,11]],override));
});
