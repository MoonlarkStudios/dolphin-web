// SPDX-License-Identifier: GPL-2.0-or-later
// Summarize saved windows offline. Each clock, counter and interval series
// resets per window. The last window also appears as the row's report.
import {active,check,count,examine,finite,number,positive,table} from './records.mjs';

const time = x => finite(x) && x >= 0;
const sum = (xs,read) => xs.reduce((total,x) => total+read(x),0);
const max = (xs,read) => xs.length ? Math.max(...xs.map(read)) : null;
const min = (xs,read) => xs.length ? Math.min(...xs.map(read)) : null;
const tally = (xs,test) => xs.filter(test).length;

function validWorker({worker:w,elapsedMs}) {
  if (!positive(elapsedMs) || !w || w.invalidFrames !== 0 ||
      ![w.new,w.repeat,w.dropped,w.older,w.unknown].every(count)) return false;
  const f = w.fresh;
  if (f?.frames !== w.new || f.intervals !== Math.min(4096,Math.max(0,w.new-1)) ||
      !count(f.over50Ms) || f.over50Ms >= Math.max(1,w.new)) return false;
  const tail = [f.p50Ms,f.p95Ms,f.p99Ms,f.p999Ms,f.maxMs];
  if (w.new && (![f.firstMs,f.ageMs].every(time) || Math.max(f.firstMs,f.ageMs) > elapsedMs+1))
    return false;
  if (!f.intervals) return tail.every(ms => ms == null);
  return tail.every((ms,i) => time(ms) && (!i || ms >= tail[i-1])) && f.maxMs <= elapsedMs+1;
}

function workerSummary(windows) {
  if (!windows.every(validWorker)) return null;
  const frames = sum(windows,w => w.worker.new);
  const gaps = windows.map(w => w.worker.fresh).filter(f => f.intervals);
  const longestMs = max(gaps,f => f.maxMs);
  const keys = ['draws','presents','missPipe','missBg','skipDraw'];
  const render = windows.every(w => keys.every(k => count(w.worker.render?.[k]))) ?
    Object.fromEntries(keys.map(k => [k,sum(windows,w => w.worker.render[k])])) : null;
  return {
    frames,render,hz:1000*frames/sum(windows,w => w.elapsedMs),
    minHz:min(windows,w => 1000*w.worker.new/w.elapsedMs),
    repeats:sum(windows,w => w.worker.repeat),drops:sum(windows,w => w.worker.dropped),
    older:sum(windows,w => w.worker.older),unknown:sum(windows,w => w.worker.unknown),
    windowsWithoutFresh:tally(windows,w => !w.worker.new),
    worstP99Ms:max(gaps,f => f.p99Ms),worstP999Ms:max(gaps,f => f.p999Ms),
    longestMs,over50Ms:sum(gaps,f => f.over50Ms),
    longestBoundaryMs:max(windows,({worker:{fresh:f},elapsedMs}) =>
      f.frames ? Math.max(f.firstMs,f.ageMs) : elapsedMs)
  };
}

function audioSummary(windows) {
  const rows = windows.map(w => w.audio);
  if (!rows.every(a => a?.valid === true && a.running === true && a.changes === 0 &&
      positive(a.clockMs) && time(a.uncoveredMs) && time(a.worstGapMs) &&
      a.worstGapMs <= a.uncoveredMs+1e-6 && a.uncoveredMs <= a.clockMs+1e-6)) return null;
  const uncoveredMs = sum(rows,a => a.uncoveredMs);
  const clockMs = sum(rows,a => a.clockMs);
  const interior = rows.every(a => count(a.interiorGaps) && count(a.near435) && a.near435 <= a.interiorGaps);
  return {
    clockMs,uncoveredMs,uncoveredMsPerMinute:60000*uncoveredMs/clockMs,
    worstGapMs:max(rows,a => a.worstGapMs),affectedWindows:tally(rows,a => a.uncoveredMs > 0),
    interiorGaps:interior ? sum(rows,a => a.interiorGaps) : null,
    near435:interior ? sum(rows,a => a.near435) : null
  };
}

function fineChanges(m) {
  return count(m.belowThreshold) && m.changes+m.belowThreshold < m.samples ? m.belowThreshold : null;
}

function motionSummary(windows) {
  const rows = windows.map(w => w.motion);
  if (!rows.every(m => m?.failed === false && count(m.samples) && m.samples >= 2 &&
      count(m.changes) && m.changes < m.samples && count(m.transparent))) return null;
  // Reset discards the previous image. No comparison across boundaries.
  const belowThreshold = rows.every(m => fineChanges(m) !== null) ? sum(rows,fineChanges) : null;
  return {changes:sum(rows,m => m.changes),comparisons:sum(rows,m => m.samples-1),belowThreshold,
    transparent:sum(rows,m => m.transparent),staticWindows:tally(rows,m => !m.changes),
    maxUnchangedMs:rows.every(m => time(m.maxUnchangedMs)) ? max(rows,m => m.maxUnchangedMs) : null};
}

function section(windows,offset = 0) {
  const elapsedMs = sum(windows,w => w.guest.elapsedMs);
  const guestSeconds = sum(windows,w => w.guest.guestSeconds);
  const heap = windows.map(w => w.memory?.jsBytes);
  const capacity = windows.map(w => w.memory?.wasmBytes);
  const worker = workerSummary(windows), motion = motionSummary(windows);
  // Keep one-based playback positions in every view. No inference about
  // game state or presentation is possible from a static canvas alone.
  const staticWithOutput = worker && motion ? windows.flatMap((w,i) =>
    w.guest.xfbOutputs && w.worker.new && !w.motion.changes ? [offset+i+1] : []) : null;
  return {
    windows:windows.length,
    observationMs:windows.every(w => positive(w.elapsedMs)) ? sum(windows,w => w.elapsedMs) : null,
    liveWindows:tally(windows,w => active(w) && w.guest.fences === 2 &&
      finite(w.elapsedMs) && w.elapsedMs >= 60000 && w.guest.elapsedMs >= 60000 &&
      w.regions?.ready === true && !w.regions.fallback),
    elapsedMs,guestSeconds,speedPercent:100000*guestSeconds/elapsedMs,
    xfbHz:1000*sum(windows,w => w.guest.xfbOutputs)/elapsedMs,
    minSpeedPercent:min(windows,w => w.guest.speedPercent),
    worker,audio:audioSummary(windows),motion,staticWithOutput,
    meanEndJsBytes:heap.every(count) ? sum(heap,v => v)/heap.length : null,
    maxEndWasmBytes:capacity.every(count) ? Math.max(...capacity) : null
  };
}

// Include the approach and recovery around a motion alert. The chain
// counter is cumulative. Adjacent ends include the observer reset and
// cannot be attributed exactly to the second observation window.
function motionContext(windows,positions) {
  if (!positions) return null;
  const around = new Set(positions.flatMap(n => [n-2,n-1,n,n+1]));
  const measured = v => count(v) ? v : null;
  return windows.flatMap((w,i) => {
    if (!around.has(i+1)) return [];
    const before = windows[i-1]?.regions?.chained, after = w.regions?.chained;
    const {inputSamples,inputChanges} = w.guest;
    return [{
      minute:i+1,changes:w.motion.changes,comparisons:w.motion.samples-1,
      belowThreshold:fineChanges(w.motion),
      draws:measured(w.worker.render?.draws),skipped:measured(w.worker.render?.skipDraw),
      xfbOutputs:w.guest.xfbOutputs,fresh:w.worker.new,drops:w.worker.dropped,
      chainsBetweenEnds:count(before) && count(after) && after >= before ? after-before : null,
      keyDown:measured(w.input?.keyDown),keyUp:measured(w.input?.keyUp),
      padChanged:inputSamples === 2 && count(inputChanges) && inputChanges <= 1 ? !!inputChanges : null
    }];
  });
}

function eligible(row) {
  const ack = row.ack;
  return row.level === 'endurance' && row.diagnostics && row.restored && row.position === 0 &&
    ack?.pausedAtAck === true && ack.silentAtAck === true && count(ack.epoch) &&
    ack.epoch > 0 && ack.epoch === ack.appliedEpoch &&
    row.profile === 'reference' && [900,1800,3600,28800].includes(row.seconds);
}

function summarize({row,windows,clean}) {
  // Only validated package fields and numeric projections cross this
  // boundary. Never copy an entire window or include a session identifier.
  const {identity,version,browser,profile,variant,cpuPerGuestSecond} = row;
  const all = section(windows);
  all.motionContext = motionContext(windows,all.staticWithOutput);
  return {schemaVersion:1,identity,version,browser,profile,variant,clean,cpuPerGuestSecond,
    all,first:section(windows.slice(0,5)),last:section(windows.slice(-5),windows.length-5)};
}

export function enduranceSummary(records) {
  check(Array.isArray(records) && records.length === 1);
  const run = examine(records[0]);
  check(eligible(run.row));
  return summarize(run);
}

// Keep old and unsuccessful reports readable even when an aggregate
// comparison would lack evidence. The ordinary table lists each minute.
export function enduranceTable(runs) {
  if (runs.length !== 1 || !eligible(runs[0].row)) return [];
  const {all,first,last} = summarize(runs[0]);
  const rows = [['All',all],['First 5',first],['Last 5',last]].map(([label,s]) => {
    const {worker:w,audio:a,motion:m} = s;
    return [label,s.liveWindows+'/'+s.windows,number(s.speedPercent,2),number(s.xfbHz,2),
      number(w?.hz,2),number(w?.worstP99Ms,2),number(w?.worstP999Ms,2),number(w?.longestMs,2),
      number(w?.windowsWithoutFresh,0),m ? m.changes+'/'+m.comparisons : '-',
      number(a?.uncoveredMs,2),number(a?.near435,0),number(s.meanEndJsBytes,0)];
  });
  return [table(['Minutes','Live','Speed %','XFB/s','Fresh Hz','Max P99','Max P99.9','Longest',
    'No fresh','Moves/pairs','Audio gap','~4.35','Mean end JS'],rows),
    'Rates use elapsed time. Tails are worst window values. Interval and canvas comparisons stop at each window boundary.',
    ...(all.staticWithOutput?.length ? [
      'Review playback windows '+all.staticWithOutput.join(', ')+
      '. Guest XFB output and fresh worker submissions continued without sampled canvas changes.',
      table(['Minute','Moves/pairs','XFB','Fresh','Drops','Chains between ends','Down','Up','Pad changed'],
        all.motionContext.map(w => [String(w.minute),w.changes+'/'+w.comparisons,
          ...[w.xfbOutputs,w.fresh,w.drops,w.chainsBetweenEnds,w.keyDown,w.keyUp].map(n => number(n,0)),
          w.padChanged == null ? '-' : w.padChanged ? 'yes' : 'no'])),
      'Down and up count browser key events. Pad compares two guest snapshots. Adjacent chain counts include the window reset.'
    ] : [])];
}
