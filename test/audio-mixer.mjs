// SPDX-License-Identifier: GPL-2.0-or-later
// Patch 0212 counts overflow skips and underrun fills of the DMA and streaming
// FIFOs in MixerFifo::Dequeue. The direct worker owns every pull. Check before
// each pull so that a delayed timer cannot admit a sixth second of audio.
// A pull that straddles the deadline belongs to the window in which it began.
export function mixerWindow(events, clock = () => performance.now()) {
  if (typeof events !== 'function') throw Error('Missing mixer queue counters');
  let start, report, until;
  return {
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
      if (start && clock() >= until) {
        report = {...report, skips:(events(0) - start.skips) >>> 0,
          fills:(events(1) - start.fills) >>> 0};
        start = undefined;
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
  if (!['observe', 'serviced'].includes(mode)) throw Error('Unexpected audio startup mode');
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected direct mixer source');
    source = source.replace(needle, () => replacement);
  }
  source += "\nimport {AUDIO_PCM_HEADER} from './devices/audio-pcm-ring.js';\n" +
    mixerWindow.toString() + '\n' + waitWithAudio.toString() + '\n';
  replace('  const mixer = {', `  const startup = mixerWindow(core._DolphinWeb_AudioQueueEvents);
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
  if (mode === 'serviced')
    replace('check(core._browser_wait());', 'check(restored ? waitWithAudio(core, producer, startup) : core._browser_wait());');
  replace('const sample = {ticks,', 'const sample = {ticks, mixerStartup:startup.sample(),');
  return source;
}
