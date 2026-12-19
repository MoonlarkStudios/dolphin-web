// SPDX-License-Identifier: GPL-2.0-or-later

// Emscripten 5.0.7 schedules the single streaming OpenAL source on this
// clock. _duration already includes playback rate. Never count unscheduled
// driver buffers, or the part of a queue beyond an interruption.
export function scheduledLeadMs(context) {
  const clock = context?.audioCtx;
  if (clock?.state !== 'running' || !context.sources) return null;
  const sources = Object.values(context.sources);
  if (sources.length !== 1 || sources[0]?.state === 0x1013 /* AL_PAUSED */) return null;
  const queue = sources[0]?.audioQueue;
  const now = clock.currentTime;
  if (!Array.isArray(queue) || !Number.isFinite(now)) return null;
  let end = now;
  for (const packet of queue) {
    const start = packet?._startTime, duration = packet?._duration;
    if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) return null;
    if (start > end) break;
    end = Math.max(end, start + duration);
  }
  return (end - now) * 1000;
}

// Give a depleted source time to refill, then return a translation slice
// even if the guest cannot keep up. The two thresholds prevent oscillation
// around one field. Keep the resume threshold below the driver's 38 ms target.
const lowMs = 17, recoveredMs = 30;
const checkMs = 12, maxSliceWaitMs = 96;
const recoveryMs = 5000, maxWaitMs = 3500;

function sleep(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, {once:true});
  });
}

// Only the first restore can open a recovery window. Repeated loads,
// a frozen audio clock and continuous starvation cannot renew the budget.
export function createTranslationPacer(leadMs, {now = () => performance.now(), wait = sleep} = {}) {
  let until, waited = 0, pauses = 0;
  async function beforeTranslate(signal, firstAppliedAt) {
    if (!Number.isFinite(firstAppliedAt) || waited >= maxWaitMs) return;
    until ??= firstAppliedAt + recoveryMs;
    const deadline = Math.min(until, now() + maxSliceWaitMs);
    let threshold = lowMs;
    while (!signal.aborted) {
      const start = now();
      const delay = Math.min(checkMs, deadline - start, maxWaitMs - waited);
      if (delay < 1) return;
      const lead = leadMs();
      if (!Number.isFinite(lead) || lead >= threshold) return;
      ++pauses;
      await wait(delay, signal);
      waited += now() - start;
      threshold = recoveredMs;
    }
  }
  return {beforeTranslate, metrics:() => ({pauses, waitedMs:Math.round(waited)})};
}
