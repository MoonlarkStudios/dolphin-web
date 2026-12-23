// SPDX-License-Identifier: GPL-2.0-or-later
// Install after observeRefill, only in extra diagnostic replays. All hooks
// run on the browser thread and use its existing OpenAL context clock.
// Nothing here reads PCM, polls the core or schedules another audio node.
export function observeRefillTrace(mode = 'profile', sampleTimer) {
  const fields = mode === 'fields' ? window.restoreFields : undefined;
  const steady = mode === 'transition' && typeof sampleTimer === 'function';
  if (mode !== 'profile' && mode !== 'release' && !fields && !steady) throw Error('Unknown OpenAL refill trace mode');
  const core = window.EJS_emulator.Module;
  const {AL, presentation} = core;
  const ctx = AL.currentCtx, clock = ctx.audioCtx;
  const sources = Object.values(ctx.sources);
  const {getSourceParam, scheduleContextAudio} = AL;
  const {reset} = presentation, {finishRefill} = window;
  if ((steady ? finishRefill !== undefined : typeof finishRefill !== 'function') ||
      typeof core._DolphinWeb_Loop !== 'function' ||
      typeof core._GetLastLoadedCheckpointGeneration !== 'function' ||
      typeof core._DolphinWeb_Profile !== 'function' ||
      typeof getSourceParam !== 'function' ||
      typeof scheduleContextAudio !== 'function' || AL.QUEUE_INTERVAL !== 25 ||
      sources.length !== 1 || !Array.isArray(sources[0].bufQueue) || !Array.isArray(sources[0].audioQueue))
    throw Error('Unexpected OpenAL refill trace interface');

  const [source] = sources;
  const events = {polls:[], submissions:[], frames:[], timers:[], fences:[]};
  let active = false, failed = false, animation;
  function append(list, value) {
    if (list.length >= 131072) failed = true;
    else list.push(value);
  }
  // startup.js fences synchronous exports before they touch worker state.
  // Measure the existing wait, including a proxy reset inside that wait.
  // Never initiate a fence or infer a wait from a missed timer alone.
  const loop = core._DolphinWeb_Loop;
  let caller = 'otherMs';
  const tag = (key, kind) => {
    const original = core[key];
    if (typeof original !== 'function') throw Error('Missing worker fence caller');
    core[key] = function() {
      const previous = caller;
      caller = kind;
      try { return original.apply(this, arguments); }
      finally { caller = previous; }
    };
    return () => { core[key] = original; };
  };
  const untagGeneration = tag('_GetLastLoadedCheckpointGeneration', 'generationMs');
  const untagProfile = tag('_DolphinWeb_Profile', 'profileMs');
  core._DolphinWeb_Loop = function(command) {
    if (command !== 0) return loop.apply(this, arguments);
    const at = clock.currentTime;
    const result = loop.apply(this, arguments);
    if (active) append(events.fences, {at, end:clock.currentTime, caller});
    return result;
  };
  // SEC_OFFSET is read by Browser_AudioDemand, al_write and the optional
  // service lead check (even when no early batch is sent). Its absence
  // means no such poll reached the browser, not where the worker stopped.
  // The pinned driver queries SOURCE_STATE after each packet submission.
  AL.getSourceParam = function query(api, id, param) {
    if (active && ctx.sources[id] === source) {
      if (api === 'alGetSourcef' && param === 0x1024) {
        const at = clock.currentTime;
        append(events.polls, at);
        fields?.sample(at);
      }
      if (api === 'alGetSourcei' && param === 0x1010) append(events.submissions, clock.currentTime);
    }
    return getSourceParam.apply(this, arguments);
  };
  // The driver's periodic 25 ms scheduler runs independently of writes.
  // Observe it after updating the source, excluding the zero placeholder.
  AL.scheduleContextAudio = function schedule(context) {
    const result = scheduleContextAudio.apply(this, arguments);
    if (active && context === ctx) {
      const queue = source.bufQueue;
      const remaining = queue.length === 1 && queue[0].id === 0 ? 0 : queue.length - source.bufsProcessed;
      const at = clock.currentTime;
      append(events.timers, {at, remaining, scheduled:source.audioQueue.length,
        polls:events.polls.length, submissions:events.submissions.length});
      fields?.sample(at);
      if (steady) sampleTimer();
    }
    return result;
  };
  function frame() {
    append(events.frames, clock.currentTime);
    animation = requestAnimationFrame(frame);
  }
  function begin() {
    active = true;
    animation = requestAnimationFrame(frame);
  }
  function finish() {
    active = false;
    cancelAnimationFrame(animation);
    core._DolphinWeb_Loop = loop;
    untagProfile();
    untagGeneration();
    AL.getSourceParam = getSourceParam;
    AL.scheduleContextAudio = scheduleContextAudio;
    const refill = steady ? {} : finishRefill();
    if (failed || AL.currentCtx !== ctx || ctx.sources[source.id] !== source ||
        (mode === 'profile' && !events.fences.some(f => f.caller === 'profileMs')))
      throw Error('Incomplete OpenAL refill trace');
    return {...refill, events};
  }
  if (steady) {
    begin();
    return finish;
  }
  presentation.reset = function() {
    const result = reset.call(this);
    begin();
    return result;
  };
  window.finishRefill = finish;
}

const round = n => Math.round(n * 100) / 100;
const valid = n => Number.isFinite(n) && n >= 0;
const count = n => valid(n) && Number.isSafeInteger(n);
const thresholdMs = 50; // Two missed scheduler periods.

function requireTrace(condition) {
  if (!condition) throw Error('Inconsistent refill trace');
}

// Use exactly the fresh, uncancelled schedule and the field-aligned bounds
// from refillSummary. Keep gaps clipped at each boundary, including tails.
function holes(intervals, start, end) {
  const result = [];
  let cursor = start;
  for (const {at, end:until} of intervals) {
    if (at >= end) break;
    if (until <= at || until <= cursor) continue;
    if (at > cursor) result.push([cursor, at]);
    cursor = until;
  }
  if (cursor < end) result.push([cursor, end]);
  return result;
}

const activity = ['polls','submissions','frames','timers'];
const callers = ['generationMs','profileMs','otherMs'];

// This dimension overlaps the scheduler bins. Count a blocking call once
// even when it spans multiple gaps. Exclude portions with scheduled audio.
function fenceOverlap(fences, gaps) {
  const result = {count:0, generationMs:0, profileMs:0, otherMs:0};
  let i = 0;
  for (const {at, end, caller} of fences) {
    while (i < gaps.length && gaps[i][1] <= at) ++i;
    let overlap = 0;
    for (let j = i; j < gaps.length && gaps[j][0] < end; ++j) {
      const [a,b] = gaps[j];
      overlap += Math.min(end, b) - Math.max(at, a);
    }
    if (overlap > 0) ++result.count;
    result[caller] += overlap * 1000;
  }
  for (const key of callers) result[key] = round(result[key]);
  return result;
}

function counts(events, from, to) {
  const times = list => list.filter(t => t >= from && t < to).length;
  const timers = events.timers.filter(t => t.at >= from && t.at < to);
  return {polls:times(events.polls), submissions:times(events.submissions), frames:times(events.frames),
    timers:timers.length, emptyTimers:timers.filter(t => !t.remaining).length};
}

// Preserve the unrounded boundaries for the VI comparison. Prefer the
// first gap on a tie and ignore sub-resolution floating point residue.
export function largestAudioGap(events, intervals, from, to) {
  let largest;
  for (const [a, b] of holes(intervals.toSorted((x,y) => x.at - y.at), from, to)) {
    if (!largest || b - a > largest.end - largest.start) largest = {start:a, end:b};
  }
  if (!largest || !round((largest.end - largest.start) * 1000)) return null;
  return {...largest, ...counts(events, largest.start, largest.end)};
}

// Conservative attribution. Count a producer drought only between two
// timely ticks inside the same hole, both with no audio left, and with
// neither a poll nor a submission in between. Beyond 50 ms without a
// timer, count only the excess as late. Leave ambiguous edges unassigned.
function windowSummary(events, intervals, from, to) {
  const gaps = holes(intervals, from, to);
  let uncovered = 0, emptyNoPoll = 0, emptyWithPoll = 0, pending = 0, lateTimer = 0;
  let first = null, sustained = 0;
  let i = 0;
  for (const [start, end] of gaps) {
    const durationMs = (end - start) * 1000;
    uncovered += durationMs;
    if (durationMs >= thresholdMs) {
      ++sustained;
      first ??= {offsetMs:round((start - from) * 1000), durationMs:round(durationMs),
        ...counts(events, start, end), fences:fenceOverlap(events.fences, [[start,end]])};
    }
    while (i < events.timers.length && events.timers[i].at <= start) ++i;
    let last;
    while (i < events.timers.length && events.timers[i].at < end) {
      const t = events.timers[i++];
      const width = (t.at - (last?.at ?? start)) * 1000;
      if (width > thresholdMs) lateTimer += width - thresholdMs;
      else if (last && !last.scheduled && !t.scheduled) {
        if (!last.remaining && !t.remaining) {
          if (last.polls === t.polls && last.submissions === t.submissions) emptyNoPoll += width;
          else emptyWithPoll += width;
        } else if (last.remaining && t.remaining) pending += width;
      }
      last = t;
    }
    lateTimer += Math.max(0, (end - (last?.at ?? start)) * 1000 - thresholdMs);
  }
  return {...counts(events, from, to), durationMs:round((to - from) * 1000), first, sustained,
    fences:fenceOverlap(events.fences, gaps),
    emptyNoPollMs:round(emptyNoPoll), emptyWithPollMs:round(emptyWithPoll), pendingMs:round(pending),
    lateTimerMs:round(lateTimer), otherMs:round(uncovered - emptyNoPoll - emptyWithPoll - pending - lateTimer)};
}

export function summarizeRefillTrace(events, intervals, start, from, to) {
  const {timers, polls, submissions, fences} = events;
  requireTrace(Array.isArray(fences) && fences.every(({at,end,caller}, i) =>
    valid(at) && valid(end) && at <= end && (!i || at >= fences[i-1].end) && callers.includes(caller)));
  for (const key of activity) {
    const times = key === 'timers' ? timers.map(t => t.at) : events[key];
    requireTrace(times.length && times.every((t,i) => valid(t) && t >= (i ? times[i-1] : start)));
  }
  for (const [i, t] of timers.entries()) {
    requireTrace(count(t.remaining) && count(t.scheduled) && t.scheduled <= t.remaining);
    for (const key of ['polls','submissions']) {
      const n = t[key], list = key === 'polls' ? polls : submissions;
      requireTrace(count(n) && n <= list.length && (!i || n >= timers[i-1][key]) &&
        (!n || list[n-1] <= t.at) && (n === list.length || list[n] >= t.at));
    }
  }
  const sorted = intervals.toSorted((a,b) => a.at - b.at);
  return {startup:windowSummary(events, sorted, start, from),
    gameplay:windowSummary(events, sorted, from, to)};
}

export function checkRefillTrace(refill, gameplay, expected = false) {
  const trace = refill?.trace;
  if (!expected) return requireTrace(trace === undefined && refill?.service === undefined);
  requireTrace(trace && gameplay);
  function checkFences(fences, gap) {
    requireTrace(fences && count(fences.count) && callers.every(k => valid(fences[k])) &&
      callers.reduce((ms,k) => ms + fences[k], 0) <= gap + .021 &&
      (fences.count || callers.every(k => !fences[k])));
  }
  for (const key of ['startup','gameplay']) {
    const s = trace[key];
    const gap = key === 'startup' ? refill.startupGapMs : gameplay.uncoveredMs;
    const bins = [s?.emptyNoPollMs, s?.emptyWithPollMs, s?.pendingMs, s?.lateTimerMs, s?.otherMs];
    requireTrace(s && valid(s.durationMs) && s.durationMs > 0 && bins.every(valid) && valid(gap) &&
      gap <= s.durationMs && Math.abs(bins.reduce((a,b) => a + b) - gap) <= .031 &&
      count(s.sustained) && s.sustained * thresholdMs <= gap && (s.sustained > 0) === (s.first !== null));
    const fields = [...activity, 'emptyTimers'];
    checkFences(s.fences, gap);
    requireTrace(fields.every(k => count(s[k])) && s.emptyTimers <= s.timers &&
      (!s.emptyNoPollMs && !s.emptyWithPollMs || s.emptyTimers >= 2) &&
      (!s.pendingMs || s.timers - s.emptyTimers >= 2));
    if (s.sustained) {
      const f = s.first;
      requireTrace(f && valid(f.offsetMs) && valid(f.durationMs) && f.durationMs >= thresholdMs &&
        f.durationMs <= gap && f.durationMs + f.offsetMs <= s.durationMs + .011 &&
        fields.every(k => count(f[k]) && f[k] <= s[k]) && f.emptyTimers <= f.timers);
      checkFences(f.fences, f.durationMs);
      requireTrace(f.fences.count <= s.fences.count && callers.every(k => f.fences[k] <= s.fences[k]));
    }
  }
  requireTrace(activity.every(k => trace.gameplay[k] > 0) &&
    Math.abs(trace.gameplay.durationMs - gameplay.seconds * 1000) <= 5.01);
}
