// SPDX-License-Identifier: GPL-2.0-or-later
import {audioCoverage} from './audio-schedule.mjs';
import {refillSummary} from './refill.mjs';
import {fieldWindow} from './guest-display.mjs';

// Only in the Playwright audio worklet. One word per 128-frame quantum
// covers the 540 s trial deadline at 48 kHz. No sample data leaves the
// processor, and there are no messages or allocations on the render path.
export function recordQuantum(trace, frame, left, right, result, failure) {
  const {consumedFrames, underrunFrames} = result;
  const inactive = !consumedFrames && !underrunFrames;
  const duplicate = !!trace[frame / 128];
  const invalid = !Number.isSafeInteger(frame) || frame < 0 || frame % 128 || left.length !== 128 ||
      right.length !== 128 || frame / 128 >= trace.length ||
      !Number.isInteger(underrunFrames) || underrunFrames < 0 || underrunFrames > 128 ||
      !Number.isInteger(consumedFrames) || consumedFrames < 0 ||
      (!inactive && consumedFrames + underrunFrames !== 128);
  // The browser can repeat a render timestamp while booting the disc.
  // Poison that slot so a duplicate straddling the window edge also
  // fails coverage. Once armed, even a jump back into boot is fatal.
  if (!invalid && duplicate && failure && !Atomics.load(failure, 5) && Atomics.load(trace, 0) !== -1) {
    Atomics.store(trace, frame / 128, -2);
    Atomics.store(failure, 7, frame);
    Atomics.add(failure, 6, 1);
    return;
  }
  if (invalid || duplicate) {
    // Preserve the first fault without allocating, logging, or copying
    // any PCM on the audio thread. Publish the flag after the details.
    if (Atomics.load(trace, 0) !== -1) {
      if (failure) {
        failure[0] = frame;
        failure[1] = left.length;
        failure[2] = duplicate ? 1 : 0;
        failure[3] = consumedFrames;
        failure[4] = underrunFrames;
      }
      Atomics.store(trace, 0, -1);
    }
    return;
  }
  // A running underrun always zero-fills the tail. A flush or disabled
  // ring outputs silence without incrementing the underrun counter.
  let signal = false;
  for (let i = 0; i < consumedFrames; ++i) {
    if (Math.abs(left[i]) > 1e-5 || Math.abs(right[i]) > 1e-5) {
      signal = true;
      break;
    }
  }
  // Zero means no callback. Low byte stores consumed + 1. Flags retain
  // stereo activity and distinguish prefill from a full underrun.
  Atomics.store(trace, frame / 128, 1 + consumedFrames + 256 * signal + 512 * inactive);
}

function inject(source, key, replacement) {
  if (source.split(key).length !== 2) throw Error('Unexpected audio continuity source');
  return source.replace(key, () => replacement);
}

export function observeContinuityController(source) {
  const node = 'const node = new AudioWorkletNode(';
  const options = 'processorOptions: { sab: this.workletRing.sab }';
  const prepared = inject(source, node, `const quanta = new Int32Array(new SharedArrayBuffer(204800 * 4));
      const quantumFailure = new Int32Array(new SharedArrayBuffer(8 * 4));
      globalThis.audioTrace = {context:this.context, quanta, quantumFailure};
      ${node}`);
  return inject(prepared, options, 'processorOptions: { sab: this.workletRing.sab, continuity:quanta, quantumFailure }');
}

export function observeContinuityWorklet(source) {
  const init = 'super(options);';
  const consume = 'consumeAudioPcm(this.ring, left, right, left.length, this.consumeResult);';
  const prepared = inject(source, init, init + '\n    this.trace = options.processorOptions.continuity;' +
    '\n    this.quantumFailure = options.processorOptions.quantumFailure;');
  return inject(prepared, consume, consume +
    '\n    recordQuantum(this.trace, currentFrame, left, right, this.consumeResult, this.quantumFailure);') +
    '\n' + recordQuantum.toString();
}

// Install only around a guest replay, after the disc is ready. The same
// page clock brackets both output paths. Interpolate on the audio clock
// near each VI edge instead of assuming exactly five seconds of warmup.
export function installAudioWindow(direct) {
  window.beginAudioWindow = () => {
    const player = direct ? document.querySelector('#view iframe').contentWindow : null;
    const trace = player?.audioTrace;
    const current = () => direct ? player.audioTrace?.context : window.EJS_emulator.Module.AL.currentCtx?.audioCtx;
    const context = current();
    if (context?.state !== 'running' || (direct && context.sampleRate !== 48000))
      throw Error('Missing running audio clock');
    let changed = false;
    const state = () => changed = true;
    context.addEventListener('statechange', state);
    const clocks = [];
    const sample = () => clocks.push([performance.now(), context.currentTime]);
    if (direct) Atomics.store(trace.quantumFailure, 5, 1);
    const start = performance.mark('dolphin.audio.start').startTime;
    sample();
    const timer = setInterval(sample, 100);
    window.finishAudioWindow = () => {
      clearInterval(timer);
      sample();
      const finish = performance.mark('dolphin.audio.finish').startTime;
      context.removeEventListener('statechange', state);
      if (current() !== context || context.state !== 'running' || changed)
        throw Error('Audio context changed during replay');
      const first = Math.floor(clocks[0][1] * 375);
      const last = Math.ceil(clocks.at(-1)[1] * 375);
      if (direct && Atomics.load(trace.quanta, 0) === -1) {
        const [frame, size, duplicate, consumed, missing] = trace.quantumFailure;
        throw Error(`Invalid worklet timing at frame ${frame} (start ${first * 128}, capacity ${trace.quanta.length * 128}, ` +
          `size ${size}, duplicate ${duplicate}, consumed ${consumed}, missing ${missing})`);
      }
      return {start, finish, clocks, ...(direct ?
        {first, quanta:Array.from(trace.quanta.slice(first, last)),
          bootDuplicates:Atomics.load(trace.quantumFailure, 6),
          lastBootDuplicate:Atomics.load(trace.quantumFailure, 7)} :
        {intervals:window.scheduledAudio(context), refill:window.finishRefill?.()})};
    };
  };
}

function outputTime(clocks, ms) {
  const i = clocks.findIndex(([t]) => t >= ms);
  if (i < 1) throw Error('Audio clock does not bracket measured fields');
  // The final sample can land in the same 128-frame render quantum
  // as the last timer tick. Keep a full clock interval at that edge.
  const [after, b] = clocks[i];
  const [before, a] = clocks[i >= 2 && after - clocks[i - 1][0] < 50 ? i - 2 : i - 1];
  if (after - before > 500 || !(b > a) || Math.abs((b - a) * 1000 - (after - before)) > 50)
    throw Error('Unstable audio clock near measured fields');
  return a + (ms - before) * (b - a) / (after - before);
}

function workletIntervals({first, quanta}, begin, from, to) {
  const intervals = [];
  for (let i = Math.floor(begin * 375); i < Math.ceil(to * 375); ++i) {
    const word = quanta[i - first];
    const at = i / 375;
    const frames = (word & 255) - 1;
    if (!Number.isSafeInteger(word) || word <= 0 || word > 513 || frames < 0 || frames > 128 ||
        (word & 256 && !frames) || (word & 512 && (i + 1) / 375 > from))
      throw Error('Incomplete or inactive worklet during measured fields');
    if (frames) intervals.push({at, end:(128 * i + frames) / 48000, queued:at, signal:!!(word & 256)});
  }
  return intervals;
}

export function continuitySummary(sample, window, direct) {
  const {clocks} = sample;
  if (!clocks.length || clocks.some(([ms, time], i) => !Number.isFinite(ms) || !Number.isFinite(time) ||
      time < 0 || (i && (ms < clocks[i - 1][0] || time < clocks[i - 1][1]))))
    throw Error('Invalid output clock samples');
  const begin = clocks[0][1];
  const from = outputTime(clocks, window.from), to = outputTime(clocks, window.to);
  const intervals = direct ? workletIntervals(sample, begin, from, to) : sample.intervals;
  function summarize(from, to) {
    const {seconds, buffers, nonSilent, uncoveredMs, gapsOver1Ms, worstGapMs} =
      audioCoverage({from, to, intervals});
    return {seconds, buffers, nonSilent, uncoveredMs, gapsOver1Ms, worstGapMs};
  }
  const wallMs = window.to - window.from;
  const result = {source:direct ? 'worklet' : 'openal',
    ...(sample.bootDuplicates && {bootDuplicates:sample.bootDuplicates, lastBootDuplicate:sample.lastBootDuplicate}),
    driftMs:Math.abs(1000 * (to - from) - wallMs),
    warmup:summarize(begin, from), gameplay:summarize(from, to),
    ...(sample.refill && {refill:refillSummary(sample, begin, from, to)})};
  checkContinuity(result, direct, wallMs);
  return result;
}

export function checkContinuity(value, direct, wallMs) {
  const {source, warmup, gameplay, driftMs} = value ?? {};
  if (source !== (direct ? 'worklet' : 'openal') || !Number.isFinite(wallMs) || wallMs <= 0 ||
      !Number.isFinite(driftMs) || driftMs < 0 || driftMs > wallMs * .01 ||
      Math.abs(Math.abs(gameplay?.seconds * 1000 - wallMs) - driftMs) > 10 || !(gameplay?.nonSilent > 0))
    throw Error('Missing or misaligned audio continuity evidence');
  for (const row of [warmup, gameplay]) {
    const {seconds, buffers, nonSilent, uncoveredMs, gapsOver1Ms, worstGapMs} = row ?? {};
    // Durations are rounded to 10 ms, gaps to 0.01 ms. Every observed
    // worklet buffer can cover at most 128 frames on the 48 kHz clock.
    const coveredMs = seconds * 1000 - uncoveredMs;
    if (![seconds, uncoveredMs, worstGapMs].every(n => Number.isFinite(n) && n >= 0) || !seconds ||
        ![buffers, nonSilent, gapsOver1Ms].every(n => Number.isSafeInteger(n) && n >= 0) ||
        nonSilent > buffers || coveredMs < -5.01 ||
        (!buffers && (coveredMs > 5.01 || worstGapMs !== uncoveredMs)) ||
        (direct && (coveredMs > buffers * 128 / 48 + 5.01 ||
          buffers > Math.ceil((seconds + .005) * 375) + 1)) ||
        worstGapMs > uncoveredMs || gapsOver1Ms > uncoveredMs || gapsOver1Ms > buffers + 1 ||
        (gapsOver1Ms ? worstGapMs < 1 : worstGapMs > 1))
      throw Error('Invalid audio continuity measurements');
  }
}

export async function traceAudio(page, finishTrace, direct, observeGaps) {
  await page.evaluate(installAudioWindow, direct);
  let result;
  return {
    async finish() {
      const sample = await page.evaluate(() => window.finishAudioWindow());
      const marks = await finishTrace();
      const bounds = fieldWindow(marks, sample.start, sample.finish, 'audio');
      result = continuitySummary(sample, bounds, direct);
      if (observeGaps) result.gaps = observeGaps(sample,marks,{
        from:outputTime(sample.clocks,bounds.from),to:outputTime(sample.clocks,bounds.to)
      },result.gameplay);
      return marks.filter(mark => !mark.name.startsWith('dolphin.audio.'));
    },
    summary:() => result
  };
}
