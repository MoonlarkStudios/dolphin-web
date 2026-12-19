// SPDX-License-Identifier: GPL-2.0-or-later
// One browser producer, one worklet consumer. All positions count stereo
// frames. Pad storage to a power of two so wrapping uint32 positions index
// the same samples. The requested capacity remains the admission limit.
export const PREFILL = 1, SHORTAGE = 2;
const quantum = 128;
const capacity = 0, threshold = 1, generation = 2, cutoff = 3, writeHead = 4;
const rejected = 5, peak = 6, ticks = 7, faults = 8, header = 9;
// Publish the complete consumer snapshot by flipping slots once per render.
// A suspended worklet always leaves a readable previous snapshot.
const ack = 0, readHead = 1, consumed = 2, prefill = 3, signal = 4, stride = 5;
const sampleOffset = (header + 2 * stride) * Uint32Array.BYTES_PER_ELEMENT;
const slot = tick => header + (tick & 1) * stride;
const storage = frames => 2 ** Math.ceil(Math.log2(frames));

function open(buffer) {
  const words = new Uint32Array(buffer, 0, sampleOffset / 4);
  const samples = new Int16Array(buffer, sampleOffset);
  if (!(buffer instanceof SharedArrayBuffer) || !words[capacity] ||
      words[threshold] > words[capacity] || samples.length !== storage(words[capacity]) * 2)
    throw Error('Invalid delivery ring');
  return {buffer, words, samples, mask:samples.length / 2 - 1};
}

export function createRing({capacityFrames = 2688, prefillMs = 38} = {}) {
  const target = Math.ceil(prefillMs * 48);
  if (!Number.isInteger(capacityFrames) || capacityFrames < 1 || capacityFrames > 48000 ||
      !Number.isFinite(prefillMs) || prefillMs < 0 || target > capacityFrames)
    throw RangeError('Invalid 48 kHz delivery capacity or prefill');
  const buffer = new SharedArrayBuffer(sampleOffset + storage(capacityFrames) * 4);
  const words = new Uint32Array(buffer);
  words[capacity] = capacityFrames;
  words[threshold] = target;
  return open(buffer);
}

// While the worklet is paused, seal the old generation at its write head.
// New samples can fill the whole reservoir immediately. The consumer starts
// at the saved boundary, even if several resets preceded its next quantum.
export function reset({words}) {
  Atomics.store(words, cutoff, Atomics.load(words, writeHead));
  return (Atomics.add(words, generation, 1) + 1) >>> 0;
}

function queued(words, at) {
  const current = Atomics.load(words, at + ack) === Atomics.load(words, generation);
  const read = Atomics.load(words, current ? at + readHead : cutoff);
  return (Atomics.load(words, writeHead) - read) >>> 0;
}

export function write({words, samples, mask}, pcm, frames = pcm.length / 2) {
  if (!(pcm instanceof Int16Array) || !Number.isInteger(frames) || frames < 0 || frames * 2 > pcm.length)
    throw RangeError('Expected complete stereo int16 frames');
  // A preempted producer can see a new acknowledgement with an old read
  // head when the worklet starts reusing the slot. Retry only a bounded
  // number of times, then reject this packet without moving the write head.
  let depth;
  for (let attempt = 0; attempt < 3; ++attempt) {
    const tick = Atomics.load(words, ticks);
    const observed = queued(words, slot(tick));
    if (tick !== Atomics.load(words, ticks)) continue;
    depth = observed;
    break;
  }
  if (depth === undefined || depth > words[capacity]) {
    words[rejected] += frames;
    Atomics.add(words, faults, 1);
    return 0;
  }
  const count = Math.min(frames, words[capacity] - depth);
  const head = Atomics.load(words, writeHead);
  for (let i = 0; i < count; ++i) {
    const dst = ((head + i) & mask) * 2;
    samples[dst] = pcm[2 * i];
    samples[dst + 1] = pcm[2 * i + 1];
  }
  words[rejected] += frames - count;
  words[peak] = Math.max(words[peak], depth + count);
  Atomics.store(words, writeHead, head + count);
  return count;
}

// Sample on the producer thread. Discard an observation if the consumer
// published twice while it was being read and reused the same slot.
export function snapshot({words}) {
  for (let attempt = 0; attempt < 3; ++attempt) {
    const tick = Atomics.load(words, ticks), at = slot(tick);
    const depth = queued(words, at);
    const epoch = Atomics.load(words, generation), accepted = Atomics.load(words, writeHead);
    const played = words[at + consumed], audible = words[at + signal], waiting = words[at + prefill];
    const acknowledged = words[at + ack], rendered = tick * quantum;
    if (tick !== Atomics.load(words, ticks)) continue;
    if (depth > words[capacity]) throw Error('Invalid delivery depth');
    return {capacity:words[capacity], prefillFrames:words[threshold], generation:epoch,
      resets:epoch, ack:acknowledged, accepted, rejected:words[rejected], queued:depth, peak:words[peak],
      flushed:accepted - depth - played, consumed:played, delivered:played, signal:audible,
      silent:played - audible, rendered, prefill:waiting, shortage:rendered - waiting - played,
      faults:Atomics.load(words, faults)};
  }
  throw Error('Unstable delivery snapshot');
}

export class Consumer {
  constructor(buffer, timeline) {
    this.ring = open(buffer);
    this.timeline = timeline;
    this.primed = false;
  }

  // Called only on the audio thread. No messages, waits or allocations.
  render(frame, left, right, reportedFrame = frame) {
    const {words, samples, mask} = this.ring;
    if (left?.length !== quantum || right?.length !== quantum) {
      Atomics.add(words, faults, 1);
      return false;
    }
    const tick = Atomics.load(words, ticks), at = slot(tick);
    const epoch = Atomics.load(words, generation);
    const changed = epoch !== words[at + ack];
    const read = changed ? Atomics.load(words, cutoff) : words[at + readHead];
    let depth = (Atomics.load(words, writeHead) - read) >>> 0;
    if (changed) this.primed = false;
    if (depth >= words[threshold]) this.primed = true;
    let played = this.primed ? Math.min(quantum, depth) : 0;
    let active = 0;
    for (let i = 0; i < played; ++i) {
      const src = ((read + i) & mask) * 2;
      const l = samples[src], r = samples[src + 1];
      left[i] = l / 32768;
      right[i] = r / 32768;
      if (l || r) ++active;
    }
    // A concurrent reset may have reused these slots. Suppress this entire
    // old quantum. Acknowledge the new boundary on the next pull.
    if (epoch !== Atomics.load(words, generation)) {
      depth = played = active = 0;
      this.primed = false;
    }
    left.fill(0, played);
    right.fill(0, played);
    const flags = !this.primed ? PREFILL : played < quantum ? SHORTAGE : 0;
    if (!this.timeline.write(frame, quantum, active > 0, flags, played, depth, epoch, reportedFrame))
      Atomics.add(words, faults, 1);
    const next = slot(tick + 1);
    words[next + ack] = epoch;
    words[next + readHead] = read + played;
    words[next + consumed] = words[at + consumed] + played;
    words[next + signal] = words[at + signal] + active;
    words[next + prefill] = words[at + prefill] + (flags === PREFILL ? quantum : 0);
    Atomics.store(words, ticks, tick + 1);
    return true;
  }
}
