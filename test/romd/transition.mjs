// SPDX-License-Identifier: GPL-2.0-or-later
// Additional instrumentation for a dedicated packaged-player diagnostic.
import {producerKeys} from '../audio-restore.mjs';
import {largestAudioGap,summarizeRefillTrace} from '../refill-trace.mjs';
import {summarizePresentation} from '../presentation.mjs';

// Installed between the existing second and third endurance windows. No
// extra field fences, restore, GPU readbacks or changes to refill policy.
export function beginTransition(count) {
  const core = window.EJS_emulator.Module;
  const clock = core.AL.currentCtx.audioCtx;
  const now = () => performance.timeOrigin + performance.now();
  const samples = [];
  let vi, timers, counters, io, overflow = false, timeout, enabled = false;
  if (window.finishTransition || window.finishRefill) throw Error('Overlapping trace');
  function sample() {
    if (samples.length >= 4096) { overflow = true; return; }
    const from = now(), audio = clock.currentTime;
    const values = Array.from({length:count}, (_, i) => Atomics.load(counters,i+1));
    const {reads,readUs,cpuWaits,cpuWaitUs} = io.read();
    const word = i => core._DolphinWeb_HarnessEfbSyncWord(i) >>> 0;
    const progress = {reads,readUs,cpuWaits,cpuWaitUs,transfers:core._DolphinWeb_RegionTransfers(),
      deferredUs:word(5),deferredBehindUs:word(6),immediateUs:word(21),immediateBehindUs:word(22)};
    samples.push({from,to:now(),audio,values,progress});
  }
  function close() {
    clearTimeout(timeout);
    delete window.finishTransition;
    try { return timers?.().events; }
    finally {
      try { vi?.stop(); }
      finally {
        try { if (enabled) core._DolphinWeb_HarnessLoadStatsEnable(0); }
        finally { if (io) window.endTransitionIo(); }
      }
    }
  }
  try {
    if (core._DolphinWeb_HarnessLoadStats()) throw Error('Existing producer counters');
    // Reset EFB counters before arming the VI observer. The shared helper
    // validates DVD and EFB totals and releases its scratch space on exit.
    window.beginTransitionIo();
    io = window.restoreIo;
    vi = window.beginTransitionVi(core);
    core._DolphinWeb_HarnessLoadStatsEnable(1);
    enabled = true;
    const ptr = core._DolphinWeb_HarnessLoadStats() >>> 0;
    if (!ptr || !(core.HEAPU8.buffer instanceof SharedArrayBuffer) ||
        core._DolphinWeb_HarnessLoadStatsWords() !== count + 1)
      throw Error('Missing producer counters');
    counters = new Uint32Array(core.HEAPU8.buffer,ptr,count + 1);
    if (Atomics.load(counters,0) !== 2) throw Error('Unknown producer counters');
    sample();
    timers = window.transitionRefill('transition', sample);
    timeout = setTimeout(close, 45_000);
    window.finishTransition = (end, intervals, steering) => {
      let scanouts, events;
      try {
        scanouts = vi.finish();
        sample();
        if (overflow || clock !== core.AL.currentCtx.audioCtx) throw Error('Interrupted trace');
      } finally { events = close(); }
      return {samples,scanouts,events,end,steering,intervals:intervals.map(({at,end}) => ({at,end}))};
    };
  } catch (error) {
    close();
    throw error;
  }
}

const round = n => Math.round(n * 100) / 100;
function check(ok) {
  if (!ok) throw Error('Inconsistent transition observation');
}

// All counters are cumulative. The CPU publishes transfers at slice
// boundaries. DVD and EFB waits are visible only after they return.
const progressKeys = ['reads','readUs','cpuWaits','cpuWaitUs','transfers',
  'deferredUs','deferredBehindUs','immediateUs','immediateBehindUs'];

function work(a,b) {
  if (!a || !b || a.to >= b.from) return null;
  return {minSpanMs:round(b.from-a.to),maxSpanMs:round(b.to-a.from),
    ...Object.fromEntries(producerKeys.map((key,i) => [key,(b.values[i] - a.values[i]) >>> 0])),
    ...Object.fromEntries(progressKeys.map(key => [key,b.progress[key]-a.progress[key]]))};
}

// Never interpolate browser time from audio time through a long stall.
// Bound both edges by paired observations on the existing OpenAL timer.
function audioBounds(gap,samples,origin,frames) {
  if (!gap) return null;
  const left = frames.findLastIndex(at => at < gap.start);
  const right = frames.findIndex(at => at >= gap.end);
  let maxFrameMs = null;
  if (left >= 0 && right > left) {
    maxFrameMs = 0;
    for (let i = left+1; i <= right; ++i)
      maxFrameMs = Math.max(maxFrameMs,round(1000*(frames[i]-frames[i-1])));
  }
  const before = samples.findLast(s => s.audio < gap.start);
  const after = samples.find(s => s.audio > gap.end);
  const inside = samples.filter(s => s.audio > gap.start && s.audio < gap.end);
  return {durationMs:round(1000*(gap.end-gap.start)),
    outerStartMs:before ? round(before.from-origin) : null,
    outerEndMs:after ? round(after.to-origin) : null,
    innerStartMs:inside.length >= 2 ? round(inside[0].to-origin) : null,
    innerEndMs:inside.length >= 2 ? round(inside.at(-1).from-origin) : null,
    frames:gap.frames,maxFrameMs,
    timers:gap.timers,emptyTimers:gap.emptyTimers,polls:gap.polls,submissions:gap.submissions};
}

// Match frameCoverage's first longest interval, including both window edges.
// Keep the original timestamps for trace alignment. An edge or an unknown
// tag does not establish a complete hold between two fresh submissions.
function freshInterval(display) {
  const summary = summarizePresentation(display,{extended:true});
  let from = display.from, anchored = false, longest;
  function close(to,complete) {
    if (!longest || to-from > longest.to-longest.from)
      longest = {from,to,complete:anchored && complete};
    from = to;
    anchored = true;
  }
  for (const {kind,at} of display.frames) {
    if (at < display.from || at > display.to) continue;
    if (kind === 'new') close(at,true);
    if (kind === 'unknown') anchored = false;
  }
  close(display.to,false);
  check(round(longest.from-display.from) === summary.longestStartMs &&
    round(longest.to-longest.from) === summary.longestMs);
  return longest;
}

// Only derived durations, relative offsets and counters leave the runner.
export function transitionReport(trace,display,onGap) {
  const {scanouts,events,samples,end,intervals,steering} = trace ?? {};
  check(Array.isArray(samples) && samples.length >= 3 && samples.length <= 4096);
  for (const [i,s] of samples.entries()) {
    check([s.from,s.to,s.audio].every(Number.isFinite) && s.to >= s.from &&
      (!i || s.from >= samples[i-1].to && s.audio >= samples[i-1].audio) &&
      progressKeys.every(key => Number.isSafeInteger(s.progress?.[key]) &&
        s.progress[key] >= (i ? samples[i-1].progress[key] : 0)) &&
      s.values.length === producerKeys.length && s.values.every(n => n === (n >>> 0)));
  }
  const start = samples[0].audio;
  check(start < end && end <= samples.at(-1).audio &&
    samples[0].from >= display.from && samples.at(-1).to <= display.to &&
    scanouts.from >= display.from && scanouts.to <= samples.at(-1).to &&
    scanouts.fields.length >= 2 && scanouts.fields.length <= 8192);
  const {fields} = scanouts;
  const stalls = [];
  let longest;
  for (const [i,b] of fields.entries()) {
    check(b.at >= scanouts.from && b.at <= scanouts.to && Number.isSafeInteger(b.ticks) &&
      b.ticks >= 0 && Number.isSafeInteger(b.vi) && b.vi > 0);
    if (!i) continue;
    const a = fields[i-1];
    check(b.vi === a.vi+1 && b.ticks > a.ticks && b.at >= a.at);
    const ms = b.at-a.at;
    if (ms > 50) stalls.push(ms);
    if (longest && longest.ms >= ms) continue;
    longest = {a,b,ms};
  }
  const {a,b,ms} = longest;
  const {deadline,before,after} = steering ?? {};
  check([deadline,before,after].every(Number.isFinite) && display.from <= deadline && deadline <= before &&
    scanouts.from <= before && before <= after && after <= scanouts.to);
  const priorVi = fields.findLast(f => f.at < before)?.vi ?? null;
  const nextVi = fields.find(f => f.at > after)?.vi ?? null;
  const inner = samples.filter(s => s.from > a.at && s.to < b.at);
  const older = samples.findLast(s => s.to < a.at);
  const newer = samples.find(s => s.from > b.at);
  const submitted = display.frames.filter(f => a.at <= f.at && f.at < b.at);
  const fresh = freshInterval(display);
  const overlap = Math.min(b.at,fresh.to) - Math.max(a.at,fresh.from);
  const gap = largestAudioGap(events,intervals,start,end);
  const audio = summarizeRefillTrace(events,intervals,start,start,end).gameplay;
  onGap?.({from:a.at,to:b.at,fresh:fresh.complete ? {from:fresh.from,to:fresh.to} : null});
  return {fields:fields.length,stalls:stalls.length,stallMs:round(stalls.reduce((v,t) => v+t,0)),
    viFromMs:round(scanouts.from-display.from),viToMs:round(scanouts.to-display.from),
    longestOverlapMs:round(Math.max(0,overlap)),
    steering:{deadlineMs:round(deadline-display.from),beforeMs:round(before-display.from),
      afterMs:round(after-display.from),priorVi,nextVi},
    longestVi:{startMs:round(a.at-display.from),durationMs:round(ms),
      guestMs:round((b.ticks-a.ticks)/486000),fresh:submitted.filter(f => f.kind === 'new').length,
      repeats:submitted.filter(f => f.kind === 'repeat').length,
      overlappingTasks:display.tasks?.filter(t => t.at < b.at && t.at+t.ms > a.at).length ?? null,
      workInside:work(inner[0],inner.at(-1)),workIncludingEdges:work(older,newer)},
    longestFresh:{startMs:round(fresh.from-display.from),durationMs:round(fresh.to-fresh.from),
      complete:fresh.complete},
    largestGap:audioBounds(gap,samples,display.from,events.frames),audio};
}
