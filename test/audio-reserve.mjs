// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into the benchmark worker. Borrow only the staged producer's
// per-pull maximum. Its minimum would allow writes above the adaptive target.
// The live producer never enables rate control or changes worklet speed.
export function installReserve(producer, active, header, prefill) {
  const original = producer.mixerBounds;
  const policy = Object.assign(Object.create(producer), {rateControl:true, ringLowMs:40});
  producer.mixerBounds = (core, fill) => {
    const words = producer.ring.header;
    if (!active(Atomics.load(words, header.EPOCH) >>> 0))
      return original.call(producer, core, fill);
    if (producer.rateControl || !core.audioQueuedFifoMs) throw Error('Unexpected mixer reserve settings');
    const bounds = original.call(policy, core, fill);
    if (!Number.isSafeInteger(bounds?.maxFrames) || bounds.maxFrames < 0)
      throw Error('Missing mixer reserve limit');
    // A cold producer can require 50 ms to start. Do not stop at the 40 ms
    // running reserve while the worklet is still waiting for startup.
    const need = Atomics.load(words, header.STATE) === prefill ? producer.startFrames - fill : 0;
    return {maxFrames:Math.max(need, bounds.maxFrames)};
  };
}

// Apply after traceMixer. The same producer serves the field, timer and wait
// paths. Its own refill still checks mute and the epoch ACK before every pull.
export function traceReserve(source) {
  const hook = '  let muted = true, paused = false, restoredTicks;';
  if (source.split(hook).length !== 2 || !source.includes('const startup = mixerWindow(') ||
      source.includes('function installReserve('))
    throw Error('Unexpected mixer reserve source');
  return source.replace(hook, () =>
    '  installReserve(producer, epoch => startup.active(epoch), AUDIO_PCM_HEADER, AUDIO_PCM_STATE_PREFILL);\n' + hook) +
    "\nimport {AUDIO_PCM_STATE_PREFILL} from './devices/audio-pcm-ring.js';\n" + installReserve.toString() + '\n';
}
