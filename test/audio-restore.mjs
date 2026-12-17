// SPDX-License-Identifier: GPL-2.0-or-later
import {audioCoverage} from './audio-schedule.mjs';
import {checkRefillTrace, observeRefillTrace, summarizeRefillTrace} from './refill-trace.mjs';

// Installed only on an explicit endurance diagnostic. Leave the release
// refill policy unchanged. The player already fences on generation and
// field reads, and reports a presentation reset after Browser_ClearAudio.
export async function observeAudioRestore(page) {
  await page.evaluate(armRestore);
  await page.evaluate(observeRefillTrace, 'release');
}

// Runs in the page. Never touch PCM, the native worker or a private file.
function armRestore() {
  const {AL, presentation} = window.EJS_emulator.Module;
  const clock = AL.currentCtx.audioCtx;
  const schedule = () => window.scheduledAudio(clock);
  const {reset, stats} = presentation;
  if (window.finishRefill || window.audioRestoreBaseline || window.finishAudioRestore ||
      clock.state !== 'running') throw Error('Cannot arm restore audio trace');

  let start, from, offset, elapsed;
  const epoch = stats.epoch + 1;
  presentation.reset = function() {
    if (start !== undefined) throw Error('Repeated audio trace reset');
    start = clock.currentTime;
    offset = schedule().length;
    return reset.apply(this, arguments);
  };
  window.audioRestoreBaseline = boundary => {
    if (!(start < boundary) || from !== undefined || stats.appliedEpoch !== epoch ||
        stats.epoch !== epoch || clock.state !== 'running')
      throw Error('Missing acknowledged audio trace reset');
    from = boundary;
    // Immediately afterwards endurance prunes expired nodes. Retain only
    // the expired post-reset intervals here. Live tails remain in the
    // schedule and can still be shortened by a subsequent stop().
    elapsed = schedule().slice(offset).filter(item => item.end <= from);
    if (schedule().slice(0, offset).some(item => item.end > from))
      throw Error('Previous audio timeline overlaps playback');
  };
  // observeRefillTrace wraps this callback, uninstalls its observers,
  // and appends the observed browser timer and producer events.
  window.finishRefill = () => {
    presentation.reset = reset;
    delete window.audioRestoreBaseline;
    delete window.finishAudioRestore;
    delete window.finishRefill;
    if (!elapsed || stats.epoch !== epoch || stats.appliedEpoch !== epoch || clock.state !== 'running')
      throw Error('Invalid audio trace timeline');
    return {start, from, intervals:elapsed.concat(schedule())};
  };
  window.finishAudioRestore = to => ({...window.finishRefill(), to});
}

const ms = seconds => Math.round(seconds * 100000) / 100;

// Reduce timing metadata on the test host. Only these aggregates enter the
// report. The first 30-second coverage must reproduce the normal window.
export function audioRestoreReport(sample, audio) {
  const {start, from, to, events, intervals} = sample ?? {};
  if (!(0 <= start && start < from && from + 5 < to) || !events ||
      !Array.isArray(intervals) || !intervals.length || intervals.some(item => item.queued < start))
    throw Error('Missing restore audio timing');
  const measured = audioCoverage({from, to, intervals});
  if (Object.keys(measured).some(key => measured[key] !== audio[key]))
    throw Error('Restore audio and playback disagree');
  const gap = (begin, end) => audioCoverage({from:begin, to:end, intervals}).uncoveredMs;
  const startupGapMs = gap(start, from);
  const trace = summarizeRefillTrace(events, intervals, start, from, to);
  checkRefillTrace({startupGapMs, trace}, audio, true);
  let first = Infinity, signal = Infinity;
  for (const item of intervals) {
    if (item.end <= item.at || item.at >= to) continue;
    first = Math.min(first, item.at);
    if (item.signal) signal = Math.min(signal, item.at);
  }
  if (!Number.isFinite(signal)) throw Error('No restore audio signal');
  return {
    firstMs:ms(first - start), firstSignalMs:ms(signal - start), startupGapMs,
    firstSecondGapMs:gap(from, from + 1),
    nextFourSecondsGapMs:gap(from + 1, from + 5),
    remainingGapMs:gap(from + 5, to),
    ...trace
  };
}
