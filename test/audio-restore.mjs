// SPDX-License-Identifier: GPL-2.0-or-later
import {audioCoverage} from './audio-schedule.mjs';
import {checkRefillTrace, largestAudioGap, observeRefillTrace, summarizeRefillTrace} from './refill-trace.mjs';
import {armRestoreFields, fieldReport} from './restore-fields.mjs';

// HarnessLoadStats v2. The header occupies word zero.
export const producerKeys = Object.freeze([
  'texLoads', 'texBytes', 'texDecodeUs', 'texCopyPushUs', 'shaderCompiles',
  'shaderGenUs', 'shaderXlatPushUs', 'pipelineMisses', 'pipelineUs',
  'xlatGlslangUs', 'xlatNagaUs', 'xlatPushUs', 'xlatWgslBytes', 'xlatDuplicates', 'xlatUntracked'
]);

const usesCounters = mode => mode === 'producer' || mode === 'fields';
export const prefixSeconds = mode => mode === 'early' ? 15 :
  mode === 'passive' || usesCounters(mode) ? 5 : 0;

// Installed only on an explicit endurance diagnostic. Leave the release
// refill policy unchanged. The player already fences on generation and
// field reads, and reports a presentation reset after Browser_ClearAudio.
export async function observeAudioRestore(page, mode, marks) {
  await page.evaluate(armRestore, mode === 'fields');
  if (mode === 'fields') await page.evaluate(armRestoreFields);
  await page.evaluate(observeRefillTrace, mode === 'fields' ? 'fields' : 'release');
  if (prefixSeconds(mode)) await page.evaluate(armPassivePrefix, {
    count:usesCounters(mode) ? producerKeys.length : 0, fields:mode === 'fields', marks,
    seconds:prefixSeconds(mode), early:mode === 'early'
  });
}

// Capture the same acknowledgement that releases ROMD's listener gain.
// The browser records the audio clock in the event handler, even if a
// timer wakes late. Keep native reads out of the entire prefix.
function armPassivePrefix({count, fields, marks, seconds, early}) {
  const trace = fields ? window.restoreFields : undefined;
  const core = window.EJS_emulator.Module;
  const {AL, presentation} = core;
  const {resetEvents, stats} = presentation;
  const clock = AL.currentCtx.audioCtx;
  const epoch = stats.epoch + 1;
  let loadStart, loadAckMs;
  let ack, counters, before, interrupted = false;
  const snapshot = () => Array.from({length:count}, (_, i) => Atomics.load(counters, i + 1));
  function changed() {
    if (loadStart === undefined || ack !== undefined || stats.epoch !== epoch || stats.appliedEpoch !== epoch) return;
    loadAckMs = performance.now() - loadStart;
    ack = clock.currentTime;
    if (marks) performance.mark(marks.start);
    if (counters) before = trace?.ack(ack) ?? snapshot();
  }
  const interrupt = () => interrupted = true;
  resetEvents.addEventListener('change', changed);
  document.addEventListener('visibilitychange', interrupt);
  clock.addEventListener('statechange', interrupt);
  window.restoreWithAudioPrefix = async restore => {
    try {
      // Test immediately before load, after staging the checkpoint. The
      // regions snapshot reads native progress, so keep it out of the sample.
      if (early && core.dolphinRegions?.()?.state !== 'preparing')
        throw Error('Missed compiler preparation before early restore');
      // Resolve the process-lifetime block before loadState. No native
      // calls or guest polling between acknowledgement and the final sample.
      if (count) {
        core._DolphinWeb_HarnessLoadStatsEnable(1);
        const ptr = core._DolphinWeb_HarnessLoadStats() >>> 0;
        const buffer = core.HEAPU8.buffer;
        if (!ptr || !(buffer instanceof SharedArrayBuffer) ||
            core._DolphinWeb_HarnessLoadStatsWords() !== count + 1)
          throw Error('Missing shared producer counters');
        counters = new Uint32Array(buffer, ptr, count + 1);
        if (Atomics.load(counters, 0) !== 2) throw Error('Unexpected producer counter version');
      }
      if (fields) trace.begin(snapshot);
      // Include synchronous work before the audio reset. The event can arrive during the call.
      loadStart = performance.now();
      const deadline = restore();
      const loadReturnMs = performance.now() - loadStart;
      for (;;) {
        const left = deadline - performance.now();
        if (interrupted || document.hidden || !stats.active || stats.epoch > epoch ||
            clock.state !== 'running' || AL.currentCtx.audioCtx !== clock || left <= 0)
          throw Error('Passive audio observation interrupted');
        const end = clock.currentTime;
        if (ack !== undefined && end >= ack + seconds) {
          if (marks) performance.mark(marks.end);
          const prefix = {ack, end, loadReturnMs, loadAckMs};
          if (counters) prefix.producer = snapshot().map((word, i) => (word - before[i]) >>> 0);
          if (fields) prefix.fields = trace.finish(end);
          const {finishAudioRestore} = window;
          window.finishAudioRestore = to => ({...finishAudioRestore(to), prefix});
          return deadline;
        }
        const wait = ack === undefined ? 25 : Math.ceil((ack + seconds - end) * 1000);
        await new Promise(resolve => setTimeout(resolve, Math.min(left, wait)));
      }
    } finally {
      delete window.restoreWithAudioPrefix;
      resetEvents.removeEventListener('change', changed);
      document.removeEventListener('visibilitychange', interrupt);
      clock.removeEventListener('statechange', interrupt);
      if (count) core._DolphinWeb_HarnessLoadStatsEnable?.(0);
      trace?.stop();
    }
  };
}

// Runs in the page. Never touch PCM, the native worker or a private file.
function armRestore(fields) {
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
    if (fields) window.restoreFields.sample(start);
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
export function audioRestoreReport(sample, audio, mode) {
  const {start, from, to, events, intervals, prefix} = sample ?? {};
  if (Boolean(prefixSeconds(mode)) !== Boolean(prefix)) throw Error('Unexpected passive audio mode');
  if (usesCounters(mode) !== Boolean(prefix?.producer)) throw Error('Unexpected producer mode');
  if ((mode === 'fields') !== Boolean(prefix?.fields)) throw Error('Unexpected field mode');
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
  let first = Infinity, signal = Infinity, afterAck = Infinity;
  for (const item of intervals) {
    if (item.end <= item.at || item.at >= to) continue;
    first = Math.min(first, item.at);
    if (!item.signal) continue;
    signal = Math.min(signal, item.at);
    if (prefix && item.end > prefix.ack) afterAck = Math.min(afterAck, Math.max(item.at, prefix.ack));
  }
  if (!Number.isFinite(signal)) throw Error('No restore audio signal');
  return {
    firstMs:ms(first - start), firstSignalMs:ms(signal - start), startupGapMs,
    firstSecondGapMs:gap(from, from + 1),
    nextFourSecondsGapMs:gap(from + 1, from + 5),
    remainingGapMs:gap(from + 5, to),
    ...trace, ...(prefix && {passive:passiveReport(sample, afterAck, mode)})
  };
}

function passiveReport({start, from, to, events, intervals, prefix}, afterAck, mode) {
  const {ack, end, loadReturnMs, loadAckMs, producer, fields} = prefix;
  if (!(start <= ack && ack + prefixSeconds(mode) <= end && end <= from) ||
      ![loadReturnMs, loadAckMs].every(value => Number.isFinite(value) && value >= 0) ||
      events.fences.some(fence => fence.at < end && fence.end > ack))
    throw Error('Invalid passive audio interval or overlapping worker fence');
  if (producer && (!Array.isArray(producer) || producer.length !== producerKeys.length ||
      producer.some(word => word !== (word >>> 0)))) throw Error('Invalid producer counters');
  const coverage = audioCoverage({from:ack, to:end, intervals});
  const {gameplay} = summarizeRefillTrace(events, intervals, start, ack, end);
  const detail = fields && fieldReport(fields, producerKeys,
    {start, ack, end, gap:largestAudioGap(events, intervals, ack, end)});
  if (detail && (detail.largestGap?.durationMs ?? 0) !== coverage.worstGapMs)
    throw Error('VI gap and audio coverage disagree');
  // Use exact boundaries even if the timer woke late. A pause can shift
  // a refill gap out of the first window and into the next one.
  const early = mode === 'early' && {
    firstFive:audioCoverage({from:ack, to:ack + 5, intervals}),
    nextTen:audioCoverage({from:ack + 5, to:ack + 15, intervals}),
    full:audioCoverage({from:ack, to:ack + 15, intervals}),
    baselineMs:ms(from - ack),
    untilPlayback:audioCoverage({from:ack, to:from, intervals}),
    after15:from > ack + 15 ? audioCoverage({from:ack + 15, to:from, intervals}) : null,
    // Compare equal lengths even when one arm takes longer to reach
    // readiness. Report a short clock explicitly instead of extrapolating.
    first45:to >= ack + 45 ? audioCoverage({from:ack, to:ack + 45, intervals}) : null
  };
  const {leadP05Ms, leadP50Ms, leadP95Ms} = coverage;
  return {ackMs:ms(ack - start), uncoveredMs:coverage.uncoveredMs, worstGapMs:coverage.worstGapMs,
    loadReturnMs:Math.round(loadReturnMs * 100) / 100, loadAckMs:Math.round(loadAckMs * 100) / 100,
    // A signal-bearing buffer may straddle acknowledgement or first appear during gameplay.
    firstSignalMs:Number.isFinite(afterAck) ? ms(afterAck - ack) : null,
    leadP05Ms, leadP50Ms, leadP95Ms, ...(early && {early}),
    gapsOver1Ms:coverage.gapsOver1Ms, nonSilent:coverage.nonSilent, ...gameplay,
    ...(producer && {producer:Object.fromEntries(producerKeys.map((key, i) => [key, producer[i]]))}),
    ...detail};
}
