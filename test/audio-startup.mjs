// SPDX-License-Identifier: GPL-2.0-or-later
import {checkStalls} from './admission-stalls.mjs';

// Runs in the worklet. Count the flush quantum and all prefill silence in
// the five seconds from the ACK. Do not change the ring or the audio output.
export function sampleStartup(processor, frame, left, right, result, available) {
  if (result.flushed) {
    processor.startup = {epoch:result.epoch, start:frame, frames:0, prefill:0, consumed:0,
      initialFill:null, firstSignal:null, underruns:0, underrunFrames:0,
      gaps:0, longestGap:0, tail:0, afterSignal:0, signalFrames:0,
      quiet:0, longestQuiet:0};
  }
  const s = processor.startup;
  if (!s || s.frames >= 240000) return;
  const count = left.length;
  if (result.epoch !== s.epoch || frame !== s.start + s.frames ||
      s.frames + count > 240000 || result.consumedFrames + result.underrunFrames > count) {
    processor.startup = null;
    return;
  }
  if (!result.consumedFrames && !result.underrunFrames) {
    if (s.initialFill !== null) {
      processor.startup = null;
      return;
    }
    s.prefill += count;
  } else {
    s.initialFill ??= available;
    s.consumed += result.consumedFrames;
    if (result.consumedFrames) s.tail = 0;
    for (let i = 0; i < count; ++i) {
      if (left[i] || right[i]) {
        s.firstSignal ??= s.frames + i;
        ++s.signalFrames;
        s.quiet = 0;
      } else if (s.firstSignal !== null) {
        s.longestQuiet = Math.max(s.longestQuiet, ++s.quiet);
      }
    }
    if (result.underrunFrames) {
      ++s.underruns;
      s.underrunFrames += result.underrunFrames;
      if (!s.tail) ++s.gaps;
      s.tail += result.underrunFrames;
      s.longestGap = Math.max(s.longestGap, s.tail);
      if (s.firstSignal !== null) s.afterSignal += result.underrunFrames;
    }
  }
  s.frames += count;
  if (s.frames === 240000) processor.port.postMessage(s);
}

function inject(source, key, replacement) {
  if (source.split(key).length !== 2) throw Error('Unexpected audio startup source');
  return source.replace(key, () => replacement);
}

export function observeWorklet(source) {
  const consume = 'consumeAudioPcm(this.ring, left, right, left.length, this.consumeResult);';
  return inject(source, consume, `const available = this.startup?.initialFill === null ?
      audioPcmAvailableFrames(this.ring.header) : 0;
    ${consume}
    sampleStartup(this, currentFrame, left, right, this.consumeResult, available);`) +
    '\nimport {audioPcmAvailableFrames} from "./audio-pcm-ring.js";\n' + sampleStartup.toString();
}

export function observeController(source) {
  const connect = 'this.workletNode = node;';
  return inject(source, connect, `const ring = this.workletRing;
      let report;
      node.port.onmessage = e => { report = e.data; };
      globalThis.audioStartup = () => ({...snapshotAudioPcmRing(ring), report});
      ${connect}`);
}

export function startupReport(before, after, mode) {
  const {epoch, epochAck, report} = after;
  if (!Number.isSafeInteger(before) || epoch !== before + 2 || epoch !== epochAck ||
      after.mixer?.epoch !== epoch ||
      !report || report.epoch !== epoch)
    throw Error('Missing audio startup after restore');
  const {start, tail, quiet, ...stats} = report;
  const row = {mode, ...stats, ...after.mixer};
  checkStartup(row, mode);
  return row;
}

export function checkProvenance(channels) {
  const metrics = ['fresh','replayed','stale','skipped','published','dropped'];
  if (!channels || Object.keys(channels).length !== 2) throw Error('Missing mixer provenance');
  for (const c of [channels.dma, channels.streaming]) {
    if (!c || Object.keys(c).length !== metrics.length ||
        metrics.some(k => !Number.isSafeInteger(c[k]) || c[k] < 0 || c[k] >= 0xffffffff) ||
        c.fresh + c.skipped > Math.max(0, c.published - 2) ||
        (!c.fresh && (c.replayed || c.skipped)))
      throw Error('Invalid mixer provenance');
  }
  if (!channels.dma.published || !(channels.dma.fresh + channels.dma.stale))
    throw Error('Missing guest DMA input or mixer pulls');
}

function checkSnapshots(start) {
  const {followup} = start;
  for (const sample of [start, followup]) {
    if (!sample || !Number.isFinite(sample.lateMs) || sample.lateMs < 0 || sample.lateMs >= 1000 ||
        !Number.isSafeInteger(sample.ringFrames) || sample.ringFrames < 0 || sample.ringFrames > 8192 ||
        !['fills','skips'].every(k => Number.isSafeInteger(sample[k]) && sample[k] >= start[k]))
      throw Error('Incomplete mixer snapshots');
    checkProvenance(sample.provenance);
  }
  // Skipped is a net gauge. A rewind can recover a previously unseen window.
  for (const fifo of ['dma','streaming']) {
    const a = start.provenance[fifo], b = followup.provenance[fifo];
    if (['fresh','replayed','stale','published','dropped'].some(k => b[k] < a[k]) ||
        b.fresh + b.skipped < a.fresh + a.skipped)
      throw Error('Mixer snapshot reset');
  }
}

export function checkStartup(s, mode) {
  const measured = mode === 'measured' || mode === 'reserve';
  const counts = ['epoch','target','prefill','consumed','initialFill','underruns','underrunFrames',
    'gaps','longestGap','afterSignal','signalFrames','longestQuiet','skips','fills','slices','refilled'];
  if (!s || (!measured && !['observe','serviced'].includes(mode)) || s.mode !== mode ||
      (!measured && ['stalls','provenance','followup','lateMs','ringFrames'].some(k => k in s)) ||
      !counts.every(k => Number.isSafeInteger(s[k]) && s[k] >= 0) ||
      !['waitMs','stepMs'].every(k => Number.isFinite(s[k]) && s[k] >= 0) ||
      !s.epoch || !s.prefill || !s.target || s.target > 5760 || s.initialFill > 8192 ||
      s.frames !== 240000 || !s.consumed || s.prefill + s.consumed + s.underrunFrames !== s.frames ||
      s.underruns > s.underrunFrames || s.underrunFrames > s.underruns * 128 ||
      s.gaps > s.underruns || s.longestGap > s.underrunFrames || s.longestGap * s.gaps < s.underrunFrames ||
      s.afterSignal > s.underrunFrames || s.signalFrames > s.consumed ||
      (s.signalFrames ? !Number.isSafeInteger(s.firstSignal) || s.firstSignal < s.prefill ||
        s.firstSignal + s.signalFrames + Math.max(s.longestQuiet, s.afterSignal) > s.frames :
        s.firstSignal !== null || s.longestQuiet || s.afterSignal) ||
      (mode === 'observe' && s.slices) || s.refilled > 4096 * s.slices)
    throw Error('Incomplete audio startup evidence');
  if (measured) {
    checkSnapshots(s);
    checkStalls(s.stalls);
  }
}
