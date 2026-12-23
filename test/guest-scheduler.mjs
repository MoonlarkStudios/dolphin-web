// SPDX-License-Identifier: GPL-2.0-or-later
import {closeSync, openSync, readSync, readdirSync} from 'node:fs';

export async function withGuestScheduler(browser, capture) {
  const session = await browser.newBrowserCDPSession();
  let scheduler;
  try {
    scheduler = await startGuestScheduler(session);
    return await capture((first, last) => {
      scheduler.stop();
      return scheduler.report(first, last);
    });
  } finally {
    scheduler?.stop();
    await session.detach();
  }
}

// Node's hrtime and Chromium trace ts both use CLOCK_MONOTONIC on Linux.
// Timestamp both sides of the reads. Never interpolate across a switch.
const now = () => Number(process.hrtime.bigint() / 1000n);
const counters = ['cpu', 'wait', 'slices', 'voluntary', 'involuntary'];

function snapshot(read, task) {
  const start = now();
  const sched = /^(\d+) (\d+) (\d+)\n?$/.exec(read(task.sched));
  const status = read(task.status);
  const end = now();
  const sample = {start, end, cpu:Number(sched?.[1]), wait:Number(sched?.[2]), slices:Number(sched?.[3]),
    cpusAllowedList:/^Cpus_allowed_list:\s*(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/m.exec(status)?.[1],
    voluntary:Number(/^voluntary_ctxt_switches:\s*(\d+)$/m.exec(status)?.[1]),
    involuntary:Number(/^nonvoluntary_ctxt_switches:\s*(\d+)$/m.exec(status)?.[1])};
  if (!sample.cpusAllowedList || !counters.every(key => Number.isSafeInteger(sample[key])))
    throw Error('Invalid task accounting');
  return sample;
}

function checkSeries(samples) {
  for (let i = 1; i < samples.length; ++i) {
    if (samples[i].cpusAllowedList !== samples[0].cpusAllowedList)
      throw Error('Guest scheduler affinity changed');
    if (samples[i].start < samples[i - 1].end ||
        counters.some(key => samples[i][key] < samples[i - 1][key]))
      throw Error('Guest scheduler counter or clock reset');
  }
}

// Ordinary playback has no per-field CPU clock. A scheduler tick may
// charge earlier work, so report increments over both observed spans.
export function observedWork(samples, first, last) {
  checkSeries(samples);
  if (!(Number.isFinite(first.ts) && Number.isFinite(last.ts) && first.ts < last.ts))
    throw Error('Invalid scheduler interval');
  const a = samples.findLast(s => s.end < first.ts), d = samples.find(s => s.start > last.ts);
  const inner = samples.filter(s => s.start > first.ts && s.end < last.ts);
  if (!a || !d || first.ts-a.start > 100000 || d.end-last.ts > 100000)
    throw Error('Missing scheduler brackets');
  const waitObserved = samples.at(-1).wait > samples[0].wait;
  function delta(x,y) {
    return {minSpanMs:(y.start-x.end)/1000,maxSpanMs:(y.end-x.start)/1000,
      cpuMs:(y.cpu-x.cpu)/1e6,runQueueMs:waitObserved ? (y.wait-x.wait)/1e6 : null,slices:y.slices-x.slices,
      voluntary:y.voluntary-x.voluntary,involuntary:y.involuntary-x.involuntary};
  }
  return {inside:inner.length > 1 ? delta(inner[0],inner.at(-1)) : null,enclosing:delta(a,d)};
}

// At both VI marks the guest is running, so Linux has already charged
// its wait on the run queue. Monotone snapshots on either side bound the
// counter at each mark, even when the preceding wait started much earlier.
export function schedulerBounds(samples, first, last) {
  checkSeries(samples);
  function bracket({ts, tts}) {
    const a = samples.findLast(s => s.end < ts), b = samples.find(s => s.start > ts);
    if (!a || !b || b.end - a.start > 250000)
      throw Error('Insufficient scheduler coverage of guest trace');
    // sum_exec_runtime can lag the thread clock until a scheduler tick.
    if (tts < a.cpu / 1000 - 2 || tts > b.cpu / 1000 + 10000)
      throw Error('Guest scheduler and trace CPU clocks disagree');
    return [a, b];
  }
  const [a, b] = bracket(first), [c, d] = bracket(last);
  const offCpuMs = (last.ts - first.ts - (last.tts - first.tts)) / 1000;
  const runQueueMinMs = (c.wait - b.wait) / 1e6;
  const runQueueMaxMs = Math.min(offCpuMs, (d.wait - a.wait) / 1e6);
  if (b.end >= c.start || c.cpu <= b.cpu || !d.wait || c.slices <= b.slices || runQueueMinMs > runQueueMaxMs)
    throw Error('Insufficient or inconsistent guest scheduler accounting');
  return {cpusAllowedList:a.cpusAllowedList,
    startBracketMs:(b.end - a.start) / 1000, endBracketMs:(d.end - c.start) / 1000,
    runQueueMinMs, runQueueMaxMs, otherOffCpuMinMs:offCpuMs - runQueueMaxMs, otherOffCpuMaxMs:offCpuMs - runQueueMinMs,
    voluntaryMin:c.voluntary - b.voluntary, voluntaryMax:d.voluntary - a.voluntary,
    involuntaryMin:c.involuntary - b.involuntary, involuntaryMax:d.involuntary - a.involuntary};
}

// Chromium supplies the renderer PID in the browser namespace, but the
// sandboxed worker may report its TID in the renderer's PID namespace.
// Require the kernel's mapping and a unique match in that exact renderer.
export function guestTask(tasks, first, last) {
  const matches = [...tasks].filter(t => t.pid === first.pid && t.tids.includes(first.tid));
  if (matches.length !== 1 || first.pid !== last.pid || first.tid !== last.tid)
    throw Error('Missing or ambiguous guest scheduler thread');
  return matches[0];
}

// The guest worker exists by the time the save is restored. Its identity
// is known only after tracing, so sample this browser's renderer tasks,
// retaining only counters. Open procfs descriptors never follow reused IDs.
export async function startGuestScheduler(session,worker) {
  if (process.platform !== 'linux') throw Error('Guest scheduler tracing requires Linux procfs');
  const {processInfo} = await session.send('SystemInfo.getProcessInfo');
  const tasks = new Map();
  // taskset also covers Node. Account for the sampler's synchronous
  // work over the entire capture, including polls outside the VI window.
  let polls = 0, pollCpuUs = 0;
  const buffer = Buffer.alloc(16384);
  const read = fd => buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
  function poll() {
    const before = process.threadCpuUsage();
    for (const [key, task] of tasks) {
      try {
        task.samples.push(snapshot(read, task));
      } catch {
        // A renderer helper may exit. Do not reconnect to the same TID.
        closeSync(task.sched);
        closeSync(task.status);
        tasks.delete(key);
      }
    }
    const cost = process.threadCpuUsage(before);
    pollCpuUs += cost.user + cost.system;
    ++polls;
  }
  const files = path => {
    try { return readdirSync(path); } catch { return []; }
  };
  for (const {type, id} of processInfo) {
    if (type !== 'renderer' || !Number.isSafeInteger(id) || id <= 0) continue;
    if (worker && id !== worker.pid) continue;
    const root = '/proc/' + id + '/task/';
    for (const tid of files(root)) {
      let sched, status;
      try {
        sched = openSync(root + tid + '/schedstat', 'r');
        status = openSync(root + tid + '/status', 'r');
        const ids = /^NSpid:[ \t]+(\d+(?:[ \t]+\d+)*)$/m.exec(read(status))?.[1].split(/\s+/).map(Number);
        if (ids?.[0] !== Number(tid)) throw Error('Missing task identity');
        if (worker && ids[0] !== worker.tid && ids.at(-1) !== worker.tid) {
          closeSync(sched);
          closeSync(status);
          continue;
        }
        tasks.set(id + ':' + tid, {pid:id, tids:[ids[0], ids.at(-1)], sched, status, samples:[]});
      } catch {
        if (sched !== undefined) closeSync(sched);
        if (status !== undefined) closeSync(status);
      }
    }
  }
  poll();
  if (!tasks.size) throw Error('No readable renderer task accounting in Linux procfs');
  let timer = setInterval(poll, worker ? 10 : 50).unref();
  return {
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      poll();
      for (const task of tasks.values()) {
        closeSync(task.sched);
        closeSync(task.status);
      }
    },
    report(first, last) {
      if (timer) throw Error('Incomplete guest scheduler capture');
      const task = guestTask(tasks.values(), first, last);
      const summarize = worker ? observedWork : schedulerBounds;
      return {...summarize(task.samples, first, last), polls, pollCpuMs:pollCpuUs / 1000};
    }
  };
}
