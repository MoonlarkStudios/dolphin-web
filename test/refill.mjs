// SPDX-License-Identifier: GPL-2.0-or-later
import {audioCoverage} from './audio-schedule.mjs';
import {summarizeRefillTrace} from './refill-trace.mjs';

// Playwright only. Browser_ClearAudio runs synchronously before reset.
// Exclude all sources queued before the reset, even if clocks coincide.
export function observeRefill(policy) {
  const core = window.EJS_emulator.Module;
  const {presentation} = core;
  const context = core.AL.currentCtx.audioCtx;
  const {reset} = presentation;
  const stats = () => JSON.parse(core.UTF8ToString(core._DolphinWeb_AudioStats()));
  const enabled = policy === 'low';
  if (core._DolphinGuestRefill(Number(enabled)) !== 1 || stats().lowWater !== enabled)
    throw Error('Worker did not select requested refill policy');
  let start, before, index, epoch;
  presentation.reset = function() {
    if (before) throw Error('Repeated worker restore');
    start = context.currentTime;
    index = window.scheduledAudio(context).length;
    before = stats();
    reset.call(this);
    epoch = presentation.stats.epoch;
  };
  window.finishRefill = () => {
    presentation.reset = reset;
    const after = stats();
    if (!before || before.lowWater !== enabled || after.lowWater !== enabled ||
        before.resets !== after.resets || !epoch || presentation.stats.appliedEpoch !== epoch)
      throw Error('Incomplete worker restore or changed refill policy');
    return {start, index, policy, boosts:after.boosts - before.boosts};
  };
}

export function refillSummary({refill, intervals}, begin, from, to) {
  const {start, index, policy, boosts} = refill;
  if (!(begin <= start && start < from) || !Number.isSafeInteger(index) || index < 0)
    throw Error('Invalid worker refill boundary');
  const after = intervals.slice(index);
  const fresh = after.filter(r => r.end > r.at && r.at < from);
  if (!fresh.length || fresh.some(r => r.queued < start)) throw Error('Missing post-restore refill');
  const first = Math.min(...fresh.map(r => r.at));
  const startup = audioCoverage({from:start, to:from, intervals:fresh});
  const lead = audioCoverage({from, to, intervals:after});
  const round = n => Math.round(n * 100) / 100;
  return {policy, boosts, resetMs:round(1000 * (start - begin)), firstMs:round(1000 * (first - start)),
    startupGapMs:startup.uncoveredMs, leadP50Ms:lead.leadP50Ms, leadP95Ms:lead.leadP95Ms,
    ...(refill.events && {trace:summarizeRefillTrace(refill.events, after, start, from, to)})};
}

export function checkRefill(result, expected, warmup) {
  if (expected === undefined && result === undefined) return;
  const {policy, boosts, resetMs, firstMs, startupGapMs, leadP50Ms, leadP95Ms} = result ?? {};
  if (!['normal','low'].includes(expected) || policy !== expected ||
      !Number.isSafeInteger(boosts) || boosts < 0 || (policy === 'normal' && boosts) ||
      ![resetMs, firstMs, startupGapMs, leadP50Ms, leadP95Ms].every(n => Number.isFinite(n) && n >= 0) ||
      firstMs > startupGapMs || startupGapMs > warmup.uncoveredMs ||
      resetMs + startupGapMs > warmup.seconds * 1000 + 5.01 || leadP50Ms > leadP95Ms)
    throw Error('Inconsistent worker refill evidence');
}
