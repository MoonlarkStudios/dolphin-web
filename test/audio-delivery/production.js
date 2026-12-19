// SPDX-License-Identifier: GPL-2.0-or-later
// Probe-only Wasm32 ABI from test/audio-production.h. The four blocks
// remain at fixed offsets for this instance. Keep the heap views on the
// page and worklet. Only the append-only sample log is read for analysis.
export const stageNames = Object.freeze(['outside', 'waitSlot', 'padsProxy', 'pads', 'sync',
  'outputProxy', 'present', 'demand', 'mix', 'handoff', 'resume', 'serviceProxy']);
const resetting = 0x80000000;
const words = 22; // epoch, six output counters, two six-counter FIFOs, stamps and field credits

export function createProduction(heapBuffer, bytePointer, capacity = 24000) {
  if (!(heapBuffer instanceof SharedArrayBuffer)) throw Error('Expected a shared production heap');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 131072)
    throw Error('Invalid production capacity');
  function block(offset, length) {
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset % 4 || offset + length * 4 > heapBuffer.byteLength)
      throw Error('Invalid production counter address');
    return new Uint32Array(heapBuffer, offset, length);
  }
  const main = block(bytePointer, 12);
  if (Atomics.load(main, 0) !== 2) throw Error('Unknown production counter version');
  const dma = block(Atomics.load(main, 8), 6);
  const stream = block(Atomics.load(main, 9), 6);
  const slot = block(Atomics.load(main, 11), 1);
  const overlaps = (a, b) => a.byteOffset < b.byteOffset + b.byteLength && b.byteOffset < a.byteOffset + a.byteLength;
  if (overlaps(main, dma) || overlaps(main, stream) || overlaps(dma, stream) ||
      overlaps(main, slot) || overlaps(dma, slot) || overlaps(stream, slot))
    throw Error('Overlapping production counters');
  const samples = new Uint32Array(new SharedArrayBuffer((1 + capacity * words) * 4));
  return {main, dma, stream, slot, samples, capacity};
}

// Single writer. Read output counts downstream first, so a concurrent
// handoff does not make accepted frames appear to exceed frames offered.
// The epoch protects resets only. A sample can span an ordinary mixer pull.
export function sampleProduction({main, dma, stream, slot, samples, capacity}) {
  const count = Atomics.load(samples, 0);
  if (count >= capacity) return false;
  const at = 1 + count * words;
  const epoch = Atomics.load(main, 1);
  // Keep both stamps. The transition serial distinguishes a return to
  // the same stage from an uninterrupted wait in that stage.
  samples[at + 19] = Atomics.load(main, 10);
  if (!(epoch & resetting)) {
    for (let i = 5; i >= 0; --i) samples[at + 1 + i] = Atomics.load(main, 2 + i);
    for (let i = 0; i < 6; ++i) {
      samples[at + 7 + i] = Atomics.load(dma, i);
      samples[at + 13 + i] = Atomics.load(stream, i);
    }
  }
  samples[at + 20] = Atomics.load(slot, 0);
  samples[at + 21] = Atomics.load(main, 10);
  samples[at] = epoch === Atomics.load(main, 1) ? epoch : resetting;
  Atomics.store(samples, 0, count + 1);
  return true;
}

// Read the timeline first and use its prefix length if playback is live.
// A reset consumes its slot even when the counters could not be sampled.
export function readProduction({samples, capacity}) {
  const count = Atomics.load(samples, 0);
  if (count > capacity) throw Error('Invalid production sample count');
  function fifo(i) {
    return {fresh:samples[i], replayed:samples[i + 1], stale:samples[i + 2],
      skipped:samples[i + 3], published:samples[i + 4], dropped:samples[i + 5]};
  }
  const records = [];
  for (let n = 0; n < count; ++n) {
    const at = 1 + n * words;
    const epoch = samples[at];
    const before = samples[at + 19], credits = samples[at + 20], after = samples[at + 21];
    if (credits > 2) throw Error('Invalid field credits');
    if ((before & 15) >= stageNames.length || (after & 15) >= stageNames.length)
      throw Error('Invalid production stage');
    records.push(epoch & resetting ? null : {
      stamp:before === after ? before : null, credits,
      epoch, pulls:samples[at + 1], requested:samples[at + 2], mixed:samples[at + 3],
      padded:samples[at + 4], handedOff:samples[at + 5], accepted:samples[at + 6],
      dma:fifo(at + 7), stream:fifo(at + 13)
    });
  }
  return records;
}
