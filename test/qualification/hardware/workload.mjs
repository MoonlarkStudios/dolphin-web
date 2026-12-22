// SPDX-License-Identifier: GPL-2.0-or-later
// Optional Linux sidecar. Run outside the measured physical cores.
// Only aggregate counters leave this process. No signals or process scans.
import {readFileSync,readdirSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {cpuTimes} from './isolation.mjs';

const linux = {
  read:path => readFileSync(path,'utf8').trim(), list:readdirSync,
  wait:delay, now:() => performance.now(), uid:() => process.getuid()
};
function check(ok) {
  if (!ok) throw Error('Invalid workload observation');
}
const count = n => Number.isSafeInteger(n) && n >= 0;
const pid = n => count(n) && n > 0 && n <= 0x7fffffff;

function mask(text) {
  check(typeof text === 'string' && /^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(text));
  const result = [];
  for (const range of text.split(',')) {
    const [a,b=a] = range.split('-').map(Number);
    check((!result.length || result.at(-1) < a) && a <= b && b <= 65535);
    for (let i=a;i<=b;++i) result.push(i);
  }
  return result;
}

export function workloadPlan(cpus,online,siblings) {
  const selected = mask(cpus), all = mask(online), physical = new Set();
  for (const id of selected) {
    const group = mask(siblings(id));
    check(group.includes(id));
    for (const n of group) {
      check(all.includes(n) && !physical.has(n));
      physical.add(n);
    }
  }
  return {selected,siblings:all.filter(n => physical.has(n) && !selected.includes(n)),
    other:all.filter(n => !physical.has(n))};
}

const vanished = e => e.code === 'ENOENT' || e.code === 'ESRCH';
function processStat(io,path) {
  let text;
  try { text = io.read(path+'/stat'); }
  catch (e) { if (vanished(e)) return null; throw e; }
  // Skip the parenthesized name, which can itself contain parentheses.
  const f = text.slice(text.lastIndexOf(')')+2).split(' ');
  if (['Z','X'].includes(f[0])) return null;
  const parent = Number(f[1]), born = Number(f[19]), user = Number(f[11]), kernel = Number(f[12]);
  const ticks = user+kernel;
  check(text.includes(')') && [parent,born,user,kernel,ticks].every(count));
  return {parent,born,ticks};
}

// Walk only the supplied runner's children, including children forked
// by non-leader threads. A process earns credit only when every observed
// live thread is confined to the measured CPUs. Churn can inflate residuals.
function tree(io,root,selected,expected) {
  const pending = new Map([[root,null]]), ticks = new Map();
  let runner, churn = 0;
  for (const [id,parent] of pending) {
    const path = '/proc/'+id;
    const start = processStat(io,path);
    if (!start) {
      if (id === root) return null;
      ++churn;
      continue;
    }
    if (id === root) {
      runner = start.born;
      check(expected === undefined || runner === expected);
      if (expected === undefined)
        check(Number(/^Uid:\s+(\d+)/m.exec(io.read(path+'/status'))?.[1]) === io.uid());
    } else check(start.parent === parent);
    let pinned = true, observed = 0;
    const children = new Set();
    try {
      for (const tid of io.list(path+'/task')) {
        check(pid(Number(tid)));
        const task = path+'/task/'+tid;
        try {
          const status = io.read(task+'/status');
          if (/^State:\s*[ZX]/m.test(status)) continue;
          const allowed = mask(/^Cpus_allowed_list:\s*(\S+)$/m.exec(status)?.[1]);
          if (!allowed.every(n => selected.includes(n))) pinned = false;
          ++observed;
          const text = io.read(task+'/children');
          if (text) for (const child of text.split(/\s+/).map(Number)) {
            check(pid(child));
            children.add(child);
          }
        } catch (e) {
          if (!vanished(e) || processStat(io,task)) throw e;
          ++churn;
          pinned = false;
        }
      }
    } catch (e) {
      if (!vanished(e) || processStat(io,path)) throw e;
    }
    const end = processStat(io,path);
    if (!end) {
      if (id === root) return null;
      ++churn;
      continue;
    }
    check(observed && end.born === start.born && end.parent === start.parent);
    for (const child of children) {
      check(!pending.has(child));
      pending.set(child,id);
    }
    if (pinned) ticks.set(id+':'+end.born,end.ticks);
  }
  return {runner,ticks,churn,alone:pending.size === 1};
}

function series() {
  let total = 0, busy = 0, peak = 0, sustained = null;
  const recent = [];
  return (delta,consecutive) => {
    if (!consecutive) recent.length = 0;
    total += delta.total;
    busy += delta.busy;
    check(count(total) && count(busy));
    const p = 100*delta.busy/delta.total;
    peak = Math.max(peak,p);
    recent.push(p);
    if (recent.length > 3) recent.shift();
    if (recent.length === 3) sustained = Math.max(sustained ?? 0,Math.min(...recent));
    return {busyPercent:100*busy/total,peakPercent:peak,sustainedThreePercent:sustained};
  };
}

function window() {
  const emit = {selected:series(),residual:series(),siblings:series(),other:series()};
  const report = {intervals:0,elapsedMs:0,maxIntervalMs:0,overruns:0};
  let prior;
  return (prev,next,own) => {
    const ms = next.at-prev.at;
    check(ms > 0 && Number.isFinite(ms));
    ++report.intervals;
    report.elapsedMs += ms;
    report.maxIntervalMs = Math.max(report.maxIntervalMs,ms);
    for (const key of ['selected','siblings','other']) {
      const a = prev[key], b = next[key];
      if (!a) { report[key] = null; continue; }
      const total = b.total-a.total, busy = b.busy-a.busy;
      check(total > 0 && busy >= 0 && busy <= total);
      report[key] = emit[key]({total,busy},prior === prev);
      if (key === 'selected') {
        if (own > busy) ++report.overruns;
        report.residual = emit.residual({total,busy:Math.max(0,busy-own)},prior === prev);
      }
    }
    prior = next;
    return report;
  };
}

// Active means a pinned descendant persisted between observations. This
// includes setup and teardown, not just guest time. Ignore the incomplete
// interval at exit. Idle means no descendants at either endpoint.
async function collect(root,cpus,io) {
  check(pid(root) && root !== process.pid);
  const sys = '/sys/devices/system/cpu/', online = io.read(sys+'online');
  const plan = workloadPlan(cpus,online,n => io.read(sys+'cpu'+n+'/topology/thread_siblings_list'));
  const track = {all:window(),active:window(),idle:window()};
  const report = {version:1,all:null,active:null,idle:null,transitions:0,churn:0,maxScanMs:0};
  let prev;
  for (;;) {
    const start = io.now();
    const next = tree(io,root,plan.selected,prev?.runner);
    if (!next) break;
    check(io.read(sys+'online') === online);
    const stat = io.read('/proc/stat');
    for (const [k,ids] of Object.entries(plan)) next[k] = ids.length ? cpuTimes(stat,ids) : null;
    next.at = io.now();
    check(Number.isFinite(next.at-start) && next.at >= start);
    report.churn += next.churn;
    report.maxScanMs = Math.max(report.maxScanMs,next.at-start);
    const runner = root+':'+next.runner;
    if (prev) {
      let active = false, own = 0;
      for (const [key,n] of next.ticks) if (prev.ticks.has(key)) {
        const delta = n-prev.ticks.get(key);
        check(count(delta));
        own += delta;
        if (key !== runner) active = true;
      }
      check(count(own));
      report.all = track.all(prev,next,own);
      if (active) report.active = track.active(prev,next,own);
      else if (prev.alone && next.alone) report.idle = track.idle(prev,next,own);
      else ++report.transitions;
    }
    prev = next;
    await io.wait(750);
  }
  check(report.active);
  return report;
}

export async function observeWorkload(root,cpus,io = linux) {
  try {
    return await collect(root,cpus,io);
  } catch {
    throw Error('Incomplete workload observation');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    check(process.platform === 'linux' && process.argv.length === 4 && /^[1-9]\d*$/.test(process.argv[2]));
    console.log(JSON.stringify(await observeWorkload(Number(process.argv[2]),process.argv[3])));
  } catch {
    console.error('Incomplete workload observation. Expected a local runner PID and CPU list.');
    process.exitCode = 1;
  }
}
