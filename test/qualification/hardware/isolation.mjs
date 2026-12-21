// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync,readdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {cpuPlan} from './settings.mjs';

const read = path => readFileSync(path,'utf8').trim();

export function checkTask(status, mask) {
  if (/^State:\s*[ZX]/m.test(status)) return false;
  const found = /^Cpus_allowed_list:\s*(\S+)$/m.exec(status)?.[1];
  if (found !== mask)
    throw Error('Unexpected benchmark thread affinity ('+found+', expected '+mask+')');
  return true;
}

export function localPlan(name,cpus) {
  if (process.platform !== 'linux') throw Error('CPU qualification requires Linux');
  const plan = cpuPlan(name,cpus,n => read('/sys/devices/system/cpu/cpu'+n+'/topology/thread_siblings_list'));
  checkTask(read('/proc/self/status'),cpus);
  return plan;
}

export function quotaCores(text) {
  const m = /^(max|[1-9]\d*) ([1-9]\d*)$/.exec(text);
  if (!m) throw Error('Invalid aggregate CPU quota');
  return m[1] === 'max' ? null : Number(m[1]) / Number(m[2]);
}

// Aggregate quotas can constrain several CPUs at once. Never infer
// single-thread throughput from cpu.max. Do not expose cgroup paths.
function checkGroups(groups) {
  const quotas = new Set();
  for (const path of groups) {
    let folder = /^0::(\/.*)$/m.exec(path)?.[1];
    if (!folder || folder.includes('..')) throw Error('Expected unified cgroup accounting');
    while (folder !== '/') {
      try {
        const quota = quotaCores(read('/sys/fs/cgroup'+folder+'/cpu.max'));
        if (quota !== null) quotas.add(quota);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e; // controller absent at this level
      }
      folder = dirname(folder);
    }
  }
  return [...quotas].sort((a,b) => a-b);
}

function live(fn) {
  try { return fn(); } catch (e) {
    // Transient renderer threads can exit between readdir and read.
    if (!['ENOENT','ESRCH'].includes(e.code)) throw e;
  }
}

// CDP supplies Chromium's authoritative process list. Include zygotes
// and other children it omits by walking only this browser's descendants.
async function inspect(session,plan,owners) {
  const {processInfo} = await session.send('SystemInfo.getProcessInfo');
  const roots = processInfo.filter(p => p.type === 'browser');
  if (roots.length !== 1 || processInfo.some(p => !Number.isSafeInteger(p.id) || p.id <= 0))
    throw Error('Cannot identify browser processes');
  const root = roots[0].id;
  if (Number(/^PPid:\s*(\d+)$/m.exec(read('/proc/'+root+'/status'))?.[1]) !== process.pid)
    throw Error('Expected a locally launched browser');
  const renderers = new Set(processInfo.filter(p => p.type === 'renderer').map(p => p.id));
  const pending = new Set(processInfo.map(p => p.id)), groups = new Set();
  const ticks = new Map(), dedicated = new Map(), pressure = [];
  let threads = 0, processes = 0;
  function visit(pid,mask,chromium) {
    const prefix = '/proc/'+pid+'/';
    groups.add(read(prefix+'cgroup'));
    const stat = read(prefix+'stat');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    ticks.set(pid+':'+fields[19],Number(fields[11]) + Number(fields[12]));
    for (const tid of readdirSync(prefix+'task')) live(() => {
      const task = prefix+'task/'+tid+'/';
      const status = read(task+'status');
      if (!checkTask(status,mask)) return;
      if (chromium) {
        ++threads;
        if (renderers.has(pid) && /^Name:\s*DedicatedWorker/m.test(status))
          dedicated.set(tid,Number(read(task+'schedstat').split(' ')[0]));
        const children = read(task+'children');
        if (children) for (const id of children.split(/\s+/)) pending.add(Number(id));
      }
    });
    if (chromium) ++processes;
  }
  visit(process.pid,plan.cpus,false);
  for (const id of pending) live(() => visit(id,plan.cpus,true));
  for (const {cpu,pid} of owners) {
    visit(pid,String(cpu),false);
    pressure.push(Number(read('/proc/'+pid+'/schedstat').split(' ')[0]));
  }
  if (!threads || processes < 1) throw Error('Browser affinity unavailable');
  return {threads,processes,dedicated,ticks,pressure,quotas:checkGroups(groups),at:performance.now()};
}

export function cpuTimes(stat,ids) {
  let total = 0, busy = 0;
  for (const id of ids) {
    const match = new RegExp('^cpu'+id+'\\s+(.+)$','m').exec(stat);
    if (!match) throw Error('Missing online CPU');
    const values = match[1].split(/\s+/).slice(0,8).map(Number);
    if (values.length !== 8 || !values.every(Number.isSafeInteger)) throw Error('Missing CPU times');
    const all = values.reduce((a,b) => a+b);
    total += all;
    busy += all - values[3] - values[4];
  }
  return {total,busy};
}

export async function observe(session,plan,owners,run) {
  const before = read('/proc/stat'), first = await inspect(session,plan,owners);
  let polls = 0, workerPolls = 0, workers = 0, threads = 0, processes = 0;
  let previous = first, accounted = 0, maxWorkerMs = 0;
  const quotas = new Set();
  function record(sample) {
    ++polls;
    if (sample.dedicated.size) ++workerPolls;
    workers = Math.max(workers,sample.dedicated.size);
    threads = Math.max(threads,sample.threads);
    processes = Math.max(processes,sample.processes);
    for (const quota of sample.quotas) quotas.add(quota);
    for (const [id,time] of sample.ticks)
      accounted += Math.max(0,time - (previous.ticks.get(id) ?? time));
    for (const [tid,time] of sample.dedicated)
      maxWorkerMs = Math.max(maxWorkerMs,(time - (previous.dedicated.get(tid) ?? time))/1e6);
    previous = sample;
  }
  record(first);
  let pending, failure;
  const timer = setInterval(() => {
    if (!pending && !failure) pending = inspect(session,plan,owners).then(record)
      .catch(e => { failure = e; }).finally(() => { pending = undefined; });
  },750);
  let result;
  try {
    result = await run();
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (failure) throw failure;
  const last = await inspect(session,plan,owners);
  record(last);
  const after = read('/proc/stat');
  const elapsedMs = last.at - first.at;
  const contenderPercent = last.pressure.map((ns,i) => (ns-first.pressure[i])/1e4/elapsedMs);
  if (workerPolls < 2 || !(maxWorkerMs > 0)) throw Error('Insufficient browser worker observations');
  function busy(ids,subtract = 0) {
    const a = cpuTimes(before,ids), b = cpuTimes(after,ids);
    if (a.total >= b.total) throw Error('Insufficient CPU accounting');
    return Math.max(0,100 * (b.busy - a.busy - subtract) / (b.total - a.total));
  }
  const evidence = {polls,workerPolls,workers,maxWorkerMs,threads,processes,elapsedMs,
    affinityVerified:true,aggregateQuotas:[...quotas].sort((a,b) => a-b),
    unaccountedPercent:busy(plan.ids,accounted),
    smtBusyPercent:plan.smt.length ? busy(plan.smt) : null,contenderPercent};
  return {result,evidence};
}
