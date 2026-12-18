// SPDX-License-Identifier: GPL-2.0-or-later
// Patch 0212 counts overflow skips and underrun fills of the DMA and streaming
// FIFOs in MixerFifo::Dequeue. The direct worker owns every pull. Check before
// each pull so that a delayed timer cannot admit a sixth second of audio.
// A pull that straddles the deadline belongs to the window in which it began.
export function mixerWindow(events, clock = () => performance.now(), read, fill) {
  if (typeof events !== 'function') throw Error('Missing mixer queue counters');
  function channel(index) {
    // Consumer counters are stable between pulls. Sample the producer last.
    return {fresh:read(index, 0), replayed:read(index, 1), stale:read(index, 2),
      skipped:read(index, 3), dropped:read(index, 5), published:read(index, 4)};
  }
  let start, report, until;
  function snapshot() {
    return {skips:(events(0) - start.skips) >>> 0, fills:(events(1) - start.fills) >>> 0};
  }
  function measured(lateMs) {
    const ringFrames = fill();
    return {...snapshot(), lateMs, ringFrames, provenance:{dma:channel(0), streaming:channel(1)}};
  }
  return {
    active(epoch) { return report?.epoch === epoch && clock() < until; },
    begin(epoch, target) {
      report = {epoch, target, skips:null, fills:null, waitMs:0, stepMs:0, slices:0, refilled:0};
      until = clock() + 5000;
      start = {skips:events(0), fills:events(1)};
    },
    refill(producer) {
      const active = clock() < until;
      const frames = producer.refill();
      if (active) {
        ++report.slices;
        report.refilled += frames;
      }
    },
    field(key, from) {
      if (from < until)
        report[key] = Math.max(report[key], Math.min(clock(), until) - from);
    },
    sample() {
      if (start) {
        const late = clock() - until;
        if (late >= 0 && report.fills === null) {
          report = {...report, ...(read ? measured(late) : snapshot())};
          if (!read) start = undefined;
        }
        // Catch debt displaced into the first second of normal refills.
        if (read && late >= 1000) {
          report = {...report, followup:measured(late - 1000)};
          start = undefined;
        }
      }
      return report;
    }
  };
}

// The host remains on the same synchronous worker turn. Do not run commands,
// resample input, or start another field between admission attempts.
export function waitWithAudio(core, producer, startup) {
  let status;
  while ((status = core._browser_wait_slice()) === -1) startup.refill(producer);
  return status;
}

export function traceMixer(source, mode) {
  const measured = mode === 'measured' || mode === 'reserve';
  if (!measured && !['observe', 'serviced'].includes(mode)) throw Error('Unexpected audio startup mode');
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected direct mixer source');
    source = source.replace(needle, () => replacement);
  }
  source += "\nimport {AUDIO_PCM_HEADER, audioPcmAvailableFrames} from './devices/audio-pcm-ring.js';\n" +
    mixerWindow.toString() + '\n' + waitWithAudio.toString() + '\n';
  const counters = measured ?
    ', undefined, core._browser_audio_counter, () => audioPcmAvailableFrames(producer.ring.header)' : '';
  if (measured)
    replace('audioQueuedFifoMs:core._DolphinWeb_AudioQueuedFifoMs', 'audioQueuedFifoMs:core._browser_audio_depth');
  replace('  const mixer = {', `  const startup = mixerWindow(core._DolphinWeb_AudioQueueEvents${counters});
  let restored = false;
  function afterAudioChange(result) {
    if (restored && producer.ring && !producer.muted)
      startup.begin(Atomics.load(producer.ring.header, AUDIO_PCM_HEADER.EPOCH) >>> 0,
        Math.round(producer.targetFrames));
    return result;
  }
  const mixer = {`);
  replace('await files.restore(args);', 'await files.restore(args); restored = true;');
  replace("if (command !== 'stop') producer.setMuted(muted || paused);",
    "if (command !== 'stop') afterAudioChange(producer.setMuted(muted || paused));");
  replace('check(core._browser_mix(frames));', 'startup.sample();\n      check(core._browser_mix(frames));');
  for (const op of ['wait','step']) {
    const call = 'check(core._browser_' + op + '());';
    replace(call, '{ const from = performance.now(); ' + call + ' startup.field("' + op + 'Ms", from); }');
  }
  if (mode !== 'observe')
    replace('check(core._browser_wait());', 'check(restored ? waitWithAudio(core, producer, startup) : core._browser_wait());');
  replace('const sample = {ticks,', 'const sample = {ticks, mixerStartup:startup.sample(),');
  return source;
}
