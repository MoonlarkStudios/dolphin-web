// SPDX-License-Identifier: GPL-2.0-or-later
import {createProduction, observeWriters, readProduction} from './production.js';
import {createRing, reset, snapshot, write} from './ring.js';
import {createTimeline, readTimeline} from './timeline.js';
import {armClock} from './render-clock.js';
import {deliveryReport} from './report.js';

function requireTrial(test, stage) {
  if (!test) throw Error('[endurance:delivery-' + stage + ']');
}

// Observe the same complete packets that drive OpenAL. Both alternative
// consumers are silent at the destination and never feed back into demand.
export async function capture(core, guarded = false) {
  const {AL, presentation, HEAPU8} = core;
  const ctx = AL.currentCtx;
  const clock = ctx.audioCtx;
  const {resetEvents, stats} = presentation;
  const status = () => JSON.parse(core.UTF8ToString(core._DolphinWeb_AudioStats()));
  const initial = status();
  requireTrial(core._DolphinGuestAudioProduction && !core.onAudioPacket && !stats.epoch &&
    clock.state === 'running' && clock.sampleRate === 48000 && initial.rate === 48000 &&
    initial.capacity > 0, 'probe');
  const production = createProduction(HEAPU8.buffer, core._DolphinGuestAudioProduction(Number(guarded)) >>> 0);
  const writersActive = observeWriters(production);
  await Promise.all(['meter', 'processor'].map(file =>
    clock.audioWorklet.addModule(new URL('./' + file + '.js', import.meta.url))));
  // A processor returning true can outlive disconnection. Stop sampling
  // explicitly before timed gameplay, including on long endurance runs.
  const stopped = new Int32Array(new SharedArrayBuffer(4));
  let failed = false;
  const fail = () => failed = true;
  function node(name, inputs, processorOptions) {
    const n = new AudioWorkletNode(clock, name, {
      numberOfInputs:inputs, numberOfOutputs:1, outputChannelCount:[2], processorOptions:{...processorOptions, stopped}
    });
    n.onprocessorerror = fail;
    return n;
  }
  const timeline = createTimeline();
  const meter = node('delivery-meter', 1, {timeline, production});
  const mute = clock.createGain();
  mute.gain.value = 0;
  mute.connect(clock.destination);
  ctx.gain.connect(meter);
  meter.connect(clock.destination);
  const shadows = [0, 38].map(prefillMs => {
    const ring = createRing({capacityFrames:initial.capacity, prefillMs});
    const samples = createTimeline();
    const consumer = node('dolphin-delivery', 0, {buffer:ring.buffer, timeline:samples});
    consumer.connect(mute);
    return {consumer, ring, samples};
  });
  armClock(clock, [meter, ...shadows.map(s => s.consumer)]);
  const deadline = performance.now() + 2000;
  const clocks = [timeline, ...shadows.map(s => s.samples)].map(b => new Int32Array(b, 0, 1));
  while (clocks.some(c => !Atomics.load(c, 0))) {
    requireTrial(!failed && performance.now() < deadline, 'start');
    await new Promise(resolve => setTimeout(resolve, 4));
  }

  const [source] = Object.values(ctx.sources);
  const gain = () => source.gain.gain.value * ctx.gain.gain.value;
  const level = gain();
  // At this minimum gain even a one-bit S16 sample exceeds the
  // listener meter's 1e-5 threshold, matching the ring's nonzero test.
  requireTrial(Object.keys(ctx.sources).length === 1 && level / 32768 > 1e-5 && source.playbackRate === 1, 'gain');
  const packets = [];
  let clockChanges = 0;
  let start, ack, before;
  // The reset event follows the driver flush. Keep any packets queued
  // before the separate display acknowledgement. The status getter is a
  // read of browser-owned counters and never drains the guest worker.
  function resetChanged() {
    if (stats.epoch !== 1) return fail();
    if (start === undefined) {
      start = clock.currentTime;
      before = status();
      for (const {ring} of shadows) reset(ring);
    }
    if (stats.appliedEpoch === 1) ack ??= clock.currentTime;
  }
  resetEvents.addEventListener('change', resetChanged);
  core.onAudioPacket = (ptr, frames) => {
    if (start === undefined) return;
    if (frames !== 256 || packets.length >= 8192 || source.playbackRate !== 1 ||
        gain() !== level || core.HEAPU8.buffer !== HEAPU8.buffer) return fail();
    // The driver reuses this memory immediately after returning. Retain
    // only packet times and copy samples directly into the bounded rings.
    const pcm = new Int16Array(HEAPU8.buffer, ptr >>> 0, frames * 2);
    const arrival = clock.currentTime;
    packets.push(arrival);
    for (const {ring} of shadows) write(ring, pcm);
    if (clock.currentTime !== arrival) ++clockChanges;
  };
  return seconds => {
    Atomics.store(stopped, 0, 1);
    delete core.onAudioPacket;
    resetEvents.removeEventListener('change', resetChanged);
    ctx.gain.disconnect(meter);
    meter.disconnect();
    mute.disconnect();
    for (const {consumer} of shadows) consumer.disconnect();
    const after = status();
    requireTrial(writersActive(), 'execution');
    requireTrial(!failed && ack >= start && clock.currentTime >= ack + seconds &&
      stats.active && stats.epoch === 1 && ctx === AL.currentCtx && source === Object.values(ctx.sources)[0] &&
      gain() === level && clock.state === 'running', 'context');
    requireTrial(before.resets === initial.resets + 1 && !before.partial &&
      after.resets === before.resets && after.rejected === before.rejected &&
      after.suspended === before.suspended && !after.packetErrors && packets.length &&
      after.submitted - before.submitted === packets.length * 256 + after.partial, 'packets');
    const measurements = shadows.map(({samples,ring}) => {
      const counts = snapshot(ring);
      requireTrial(counts.ack === 1 && counts.generation === 1 && !counts.faults &&
        counts.accepted + counts.rejected === packets.length * 256, 'ring');
      return {samples, counts};
    });
    return analyzeLater({guarded, start, ack, seconds, packets, timeline, measurements, clockChanges,
      production:{samples:production.samples, capacity:production.capacity},
      intervals:window.scheduledAudio(clock).slice(), gain:level, capacity:initial.capacity});
  };
}

// Keep the bounded logs until the timed windows end. This closure retains
// neither PCM rings nor the instrumented heap and only returns aggregates.
function analyzeLater({timeline, measurements, production, gain, capacity, clockChanges, ...sample}) {
  return () => ({gain, capacity, clockChanges,
    ...deliveryReport({...sample, live:readTimeline(timeline), production:readProduction(production),
      measurements:measurements.map(({samples,counts}) => ({...readTimeline(samples), counts}))},
    window.enduranceCoverage)});
}
