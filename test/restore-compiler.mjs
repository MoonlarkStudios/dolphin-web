// SPDX-License-Identifier: GPL-2.0-or-later
// Chromium's top-tier events run on multiple threads. ExecuteCompilationUnits
// encloses them, so it must never be added to these CPU totals.
const kinds = new Map([
  ['wasm.TopTierCompilation', 'topTier'],
  ['wasm.CompileLazy', 'lazy'],
  ['wasm.SyncCompile', 'sync']
]);

const startMark = 'dolphin.restore.ack';
const endMark = 'dolphin.restore.end';
export const restoreMarks = Object.freeze({start:startMark, end:endMark});
const maxRecords = 100000;
const ms = us => Math.round(us / 10) / 100;

// Retain no trace arguments, module URLs, function names or guest data.
export function compilerWindow(worker) {
  const records = [];
  const coverage = {topTier:0,lazy:0,sync:0,otherName:0,otherPhase:0};
  let start, end, invalid = false;

  function collect({value}) {
    for (const {cat, ph, name, pid, tid, ts, dur, tdur} of value) {
      if (worker && (pid !== worker.pid || tid !== worker.tid)) continue;
      // A silent trace cannot exclude compilation. Count all Wasm
      // events from this task across the recording, without names.
      if (worker && cat === 'v8.wasm') {
        const kind = ph === 'X' ? kinds.get(name) ?? 'otherName' : 'otherPhase';
        coverage[kind]++;
      }
      if (cat === 'blink.user_timing' && ph === 'I') {
        if (name === startMark) {
          if (start) invalid = true;
          start = {pid, ts};
        } else if (name === endMark) {
          if (end) invalid = true;
          end = {pid, ts};
        }
      }
      if (cat !== 'v8.wasm' || ph !== 'X' || !kinds.has(name)) continue;
      if (records.length === maxRecords) {
        invalid = true;
        return;
      }
      records.push({kind:kinds.get(name), pid, ts, dur, tdur});
    }
  }

  function finish(onWindow) {
    if (invalid || !start || !end || start.pid !== end.pid ||
        ![start.pid, start.ts, end.ts].every(Number.isSafeInteger) || start.ts >= end.ts)
      throw Error('Missing or invalid restore trace bounds');
    const result = summarize(start,end);
    onWindow?.({start, end});
    return result;
  }

  function summarize(start,end) {
    const totals = Object.fromEntries(Array.from(kinds.values(), key =>
      [key, {completed:0, crossing:0, cpuUs:0, missingClock:0}]));
    for (const {kind, pid, ts, dur, tdur} of records) {
      if (pid !== start.pid) continue;
      if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(dur) || dur < 0)
        throw Error('Invalid restore compiler event');
      if (ts >= end.ts || ts + dur <= start.ts) continue;
      const total = totals[kind];
      // Do not prorate CPU time by a fraction of wall time.
      if (ts < start.ts || ts + dur > end.ts) {
        ++total.crossing;
        continue;
      }
      ++total.completed;
      if (Number.isSafeInteger(tdur) && tdur >= 0) total.cpuUs += tdur;
      else ++total.missingClock;
    }
    const result = {elapsedMs:ms(end.ts - start.ts)};
    for (const [kind, {cpuUs, ...counts}] of Object.entries(totals))
      result[kind] = {...counts, cpuMs:counts.missingClock ? null : ms(cpuUs)};
    return result;
  }

  // Round the emulation task interval inward to integer trace timestamps.
  function interval(from,to) {
    const a = Math.ceil(from), b = Math.floor(to);
    if (invalid || !worker || ![worker.pid,worker.tid,a,b].every(Number.isSafeInteger) || a >= b)
      throw Error('Invalid worker compiler interval');
    const summary = summarize({pid:worker.pid,ts:a},{pid:worker.pid,ts:b});
    // Count each microsecond at most once, even for nested events.
    // CPU totals describe completed events, this also includes partials.
    const lazy = records.filter(row => row.kind === 'lazy' && row.ts < b && row.ts+row.dur > a);
    let cursor = a, wall = 0, overlaps = 0;
    for (const {ts,dur} of lazy.sort((x,y) => x.ts-y.ts)) {
      const left = Math.max(a,ts), right = Math.min(b,ts+dur);
      if (left < cursor) ++overlaps;
      wall += Math.max(0,right - Math.max(cursor,left));
      cursor = Math.max(cursor,right);
    }
    return {coverage:{...coverage},lazyWallMs:ms(wall),lazyOverlaps:overlaps,...summary};
  }
  return {collect, finish, interval};
}

// Use a fresh session per restore. Flush and reduce the trace after the
// audio prefix and before gameplay sampling. Never poll a guest worker.
export async function traceRestoreCompiler(browser, restore, onWindow) {
  const session = await browser.newBrowserCDPSession();
  const trace = compilerWindow();
  session.on('Tracing.dataCollected', trace.collect);
  try {
    const {categories} = await session.send('Tracing.getCategories');
    if (!categories.includes('v8.wasm')) throw Error('Missing Chromium Wasm trace category');
    await session.send('Tracing.start',
      {categories:'-*,v8.wasm,blink.user_timing', transferMode:'ReportEvents'});
    const complete = new Promise(resolve => session.once('Tracing.tracingComplete', resolve));
    try {
      await restore();
    } finally {
      await session.send('Tracing.end');
    }
    if ((await complete).dataLossOccurred) throw Error('Lost restore compiler trace events');
    return trace.finish(onWindow);
  } finally {
    await session.detach();
  }
}
