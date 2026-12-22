// SPDX-License-Identifier: GPL-2.0-or-later
import {startWasmTrace} from '../../wasm-trace.mjs';

const check = ok => { if (!ok) throw Error('Qualification failed at picture compiler trace'); };
const count = n => Number.isSafeInteger(n) && n >= 0;
const begin = 'dolphin.picture.begin', end = 'dolphin.picture.end';
const names = new Map([
  ['wasm.SyncCompile','compile'],['wasm.SyncInstantiate','instantiate'],
  ['wasm.CompileLazy','lazy'],['wasm.TopTierCompilation','top']
]);
const kinds = [...names.values(),'otherTop'];
const limit = 300000;

// Windows can cut through an event. Clip wall spans before merging.
// A nested compile must not double count an enclosing constructor.
function union(events,from,to) {
  let cursor = from, covered = 0;
  for (const {start,stop,kind} of events) {
    if (kind === 'otherTop' || start >= to || stop <= cursor) continue;
    covered += Math.min(to,stop)-Math.max(cursor,start);
    cursor = Math.min(to,stop);
  }
  return covered;
}

// Keep only Chromium's public event classes, never arguments or module
// identifiers. The task comes from the verified pre-restore discovery.
// The two marks independently verify renderer identity and trace coverage.
export function compilerEvents({pid,tid}) {
  check(count(pid) && pid > 0 && count(tid) && tid > 0);
  const records = [], marks = new Map();
  function collect({value}) {
    for (const e of value) {
      if (e.pid !== pid) continue;
      if (e.cat === 'blink.user_timing' && (e.name === begin || e.name === end)) {
        check(e.ph === 'I' && !marks.has(e.name) && count(e.ts));
        marks.set(e.name,e.ts);
      }
      if (e.cat !== 'v8.wasm' || !names.has(e.name)) continue;
      const kind = e.tid === tid ? names.get(e.name) : 'otherTop';
      if (kind === 'otherTop' && names.get(e.name) !== 'top') continue;
      // Chromium can emit a short event as an instant. That establishes
      // an occurrence but supplies no duration or task clock.
      const instant = e.ph === 'I';
      check(records.length < limit && count(e.ts) && count(e.tid) && e.tid > 0 &&
        (instant || e.ph === 'X' && count(e.dur)));
      const stop = e.ts+(instant ? 0 : e.dur);
      check(count(stop));
      records.push({kind,start:e.ts,stop,cpu:instant ? undefined : e.tdur,instant});
    }
  }
  function measure(before,after,{ms,endMs}) {
    const width = Math.round(ms*1000), last = Math.round(endMs*1000);
    check(count(before) && count(after) && before <= after && after-before < width &&
      2*width <= last && marks.get(begin) <= before && marks.get(end) >= after+last);
    records.sort((a,b) => a.start-b.start);
    function windowAt(stop) {
      const innerFrom = after+stop-width, innerTo = before+stop;
      const outerFrom = before+stop-width, outerTo = after+stop;
      const tasks = Object.fromEntries(kinds.map(k => [k,
        {complete:0,edge:0,instant:0,wallUs:0,cpuUs:0,missing:0}]));
      let lazyEnd = 0, lazyOverlapUs = 0;
      for (const {kind,start,stop,cpu,instant} of records) {
        if (start >= outerTo || (stop === start ? start < outerFrom : stop <= outerFrom)) continue;
        const task = tasks[kind];
        if (start < innerFrom || start >= innerTo || stop > innerTo) ++task.edge;
        else if (instant) ++task.instant;
        else {
          ++task.complete;
          task.wallUs += stop-start;
          if (kind === 'lazy') {
            lazyOverlapUs += Math.max(0,Math.min(stop,lazyEnd)-start);
            lazyEnd = Math.max(lazyEnd,stop);
          }
          if (count(cpu)) task.cpuUs += cpu;
          else ++task.missing;
        }
      }
      for (const task of Object.values(tasks)) if (task.missing) task.cpuUs = null;
      return {tasks,lazyOverlapUs,
        coveredUs:[union(records,innerFrom,innerTo),union(records,outerFrom,outerTo)]};
    }
    return {preceding:windowAt(last-width),gap:windowAt(last)};
  }
  return {collect,measure};
}

export function validateCompiler({compiler,stacks,ms}) {
  if (compiler === undefined) return;
  check(stacks && compiler && count(stacks.resetUs));
  for (const w of [compiler.preceding,compiler.gap]) {
    const u = w?.coveredUs;
    check(Array.isArray(u) && u.length === 2 && u.every(count) && u[0] <= u[1] &&
      u[0] <= Math.round(ms*1000)-stacks.resetUs && u[1] <= Math.round(ms*1000)+stacks.resetUs &&
      w.tasks && Object.keys(w.tasks).length === kinds.length);
    let events = 0;
    for (const k of kinds) {
      const t = w.tasks[k];
      check(t && [t.complete,t.edge,t.instant,t.wallUs,t.missing].every(count) &&
        t.missing <= t.complete && (t.missing ? t.cpuUs === null : count(t.cpuUs)) &&
        (t.complete || (t.wallUs === 0 && t.cpuUs === 0)));
      events += t.complete+t.edge+t.instant;
    }
    check(events <= limit);
    if (w.lazyOverlapUs !== undefined) check(count(w.lazyOverlapUs) && w.lazyOverlapUs <= w.tasks.lazy.wallUs);
  }
}

export async function startPictureCompiler(browser,frame,task) {
  const events = compilerEvents(task);
  const trace = await startWasmTrace(browser,events.collect);
  const mark = name => frame.evaluate(name => {
    performance.mark(name);
    performance.clearMarks(name);
  },name);
  try {
    await mark(begin);
    return {
      stop:trace.stop,
      async finish(before,after,pipeline) {
        await mark(end);
        await trace.finish();
        return events.measure(before,after,pipeline);
      }
    };
  } catch {
    await trace.stop();
    throw Error('Qualification failed at picture compiler trace');
  }
}
