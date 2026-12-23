// SPDX-License-Identifier: GPL-2.0-or-later
// Run separately from playback scores. The CDP profile stays in memory.
import {join} from 'node:path';
import {core,digest,readAsset} from '../../scripts/player-package.mjs';
import {packageCore} from '../../scripts/release-frontend.mjs';
import {parseGuestSymbols} from '../guest-cpu.mjs';
import {cdpDeadline} from '../guest-cdp.mjs';
import {beginGuestCpu} from '../guest-worker.mjs';
import {beginGuestTrace} from '../guest-trace.mjs';
import {startGuestScheduler} from '../guest-scheduler.mjs';
import {compilerWindow} from '../restore-compiler.mjs';
import {transitionClock,transitionSamples} from './transition-samples.mjs';

// Use the five members from one pristine regular link. A symbol map from
// a profiling or experimental build can give unrelated names to indices.
export function linkSymbols(directory,files,expectedMap) {
  const read = name => readAsset(join(directory,name));
  const names = ['dolphin_libretro.js','dolphin_libretro.wasm','core.json','build.json','license.txt'];
  const members = Object.fromEntries(names.map(name => [name,read(name)]));
  const {data,script} = packageCore(members);
  if (digest(data) !== files[core] || digest(script) !== files['data/src/compression.js'])
    throw Error('Different transition core');
  const map = read('dolphin_libretro.js.symbols');
  if (digest(map) !== expectedMap) throw Error('Different transition symbols');
  return {symbols:parseGuestSymbols(map.toString()),mapDigest:expectedMap};
}

// Use the same worker and capture for both intervals. The longest VI and
// longest fresh hold can overlap, be disjoint or trade places across runs.
// Never add these totals or estimate a full interval from a clipped hold.
export function transitionCompilation(compiler,marks,anchors,bounds,work) {
  const {begin,end,driftMs} = transitionClock(marks,anchors,bounds);
  const fresh = bounds.fresh === null ? null : transitionClock(marks,anchors,bounds.fresh);
  return {driftMs,scheduler:work(begin,end),compilation:compiler.interval(begin,end),
    freshCompilation:fresh && compiler.interval(fresh.begin,fresh.end)};
}

// Discover the active worker before restore. Keep discovery and teardown
// outside all four windows so they never extend a steering input.
export async function sampleTransition(frame,link,capture,identify,compile) {
  const page = frame.page();
  const browser = page.context().browser();
  const session = await cdpDeadline(page.context().newCDPSession(page));
  const anchor = name => cdpDeadline(frame.evaluate(name =>
    performance.timeOrigin + performance.mark('dolphin.transition.'+name).startTime,name));
  let stage = 'worker identification';
  try {
    const origin = new URL(frame.url()).origin;
    let bounds, marks, cpu, start, finish, worker, scheduler, stopCpu, compiler;
    try {
      stopCpu = await beginGuestCpu(browser,session,link.symbols,'emulatorjs-worker',origin);
      if (process.platform === 'linux') worker = identify(stopCpu.targetId);
      if (compile) {
        // Stop V8 sampling before restore after the short discovery.
        const stop = stopCpu;
        stopCpu = undefined;
        await stop();
        compiler = compilerWindow(worker);
      }
      if (worker) {
        stage = 'worker scheduling counters';
        const system = await cdpDeadline(browser.newBrowserCDPSession());
        try { scheduler = await startGuestScheduler(system,worker); }
        finally { await cdpDeadline(system.detach()); }
      }
      stage = 'worker timing marks';
      const stopTrace = await beginGuestTrace(browser,compiler);
      try {
        start = await anchor('start');
        stage = 'worker profile replay';
        await capture(interval => {
          if (bounds) throw Error('Duplicate transition profile interval');
          bounds = interval;
        });
        stage = 'worker trace completion';
        finish = await anchor('finish');
      } finally { marks = await stopTrace(); }
      stage = 'worker profile completion';
    } finally {
      scheduler?.stop();
      if (stopCpu) cpu = await stopCpu();
    }
    stage = 'worker profile alignment';
    if (!bounds) throw Error('Missing transition profile interval');
    const work = scheduler && ((a,b) => scheduler.report({...worker,ts:a},{...worker,ts:b}));
    if (compiler) return {mapDigest:link.mapDigest,
      ...transitionCompilation(compiler,marks,{start,finish},bounds,work)};
    return {mapDigest:link.mapDigest,...transitionSamples(cpu,marks,{start,finish},bounds,work)};
  } catch {
    throw Error('ROMD qualification failed at ' + stage);
  } finally {
    await cdpDeadline(session.detach());
  }
}

// Start after media handoff but before Start or Resume. A busy pthread
// may never emit an identity event if tracing starts after startup.
// Discard every other event and every application or script URL.
export async function workerLookup(browser) {
  const session = await cdpDeadline(browser.newBrowserCDPSession());
  const ids = [];
  try {
    session.on('Tracing.dataCollected',({value}) => {
      for (const {name,pid,args} of value) {
        if (name !== 'TracingSessionIdForWorker') continue;
        ids.push({pid,tid:args?.data?.workerThreadId,id:args?.data?.workerId});
      }
    });
    await cdpDeadline(session.send('Tracing.start',{
      categories:'-*,disabled-by-default-devtools.timeline,devtools.timeline',transferMode:'ReportEvents'
    }));
  } catch (error) {
    await cdpDeadline(session.detach());
    throw error;
  }
  return async () => {
    try {
      const done = new Promise(resolve => session.once('Tracing.tracingComplete',resolve));
      const [,result] = await cdpDeadline(Promise.all([session.send('Tracing.end'),done]));
      if (result.dataLossOccurred) throw Error('Worker identity trace lost events');
      return targetId => {
        const matched = ids.filter(row => row.id === targetId);
        if (!targetId || matched.length !== 1 ||
            ![matched[0].pid,matched[0].tid].every(id => Number.isSafeInteger(id) && id > 0))
          throw Error('Ambiguous worker identity');
        return {pid:matched[0].pid,tid:matched[0].tid};
      };
    } finally { await cdpDeadline(session.detach()); }
  };
}
