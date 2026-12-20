// SPDX-License-Identifier: GPL-2.0-or-later
// Probe-only Wasm32 ABI from test/audio-production.h. All blocks
// remain at fixed offsets for this instance. Keep the heap views on the
// page and worklet. Only the append-only sample log is read for analysis.
export const stageNames = Object.freeze(['outside', 'waitSlot', 'padsProxy', 'pads', 'sync',
  'outputProxy', 'present', 'demand', 'mix', 'handoff', 'resume', 'serviceProxy']);
const resetting = 0x80000000;
// 0..18 epoch, output and FIFO counts. 19..26 core, worker, credits and guest.
// 27 is the applied guard mode. 28..31 are per-FIFO rewind decisions.
const words = 32;

export function createProduction(heapBuffer, bytePointer, capacity = 24000) {
  if (!(heapBuffer instanceof SharedArrayBuffer)) throw Error('Expected a shared production heap');
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 131072)
    throw Error('Invalid production capacity');
  const blocks = [];
  function block(offset, length) {
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset % 4 || offset + length * 4 > heapBuffer.byteLength)
      throw Error('Invalid production counter address');
    if (blocks.some(b => offset < b.byteOffset + b.byteLength && b.byteOffset < offset + length * 4))
      throw Error('Overlapping production counters');
    const view = new Uint32Array(heapBuffer, offset, length);
    blocks.push(view);
    return view;
  }
  const main = block(bytePointer, 18);
  if (Atomics.load(main, 0) !== 3) throw Error('Unknown production counter version');
  const dma = block(Atomics.load(main, 8), 6);
  const stream = block(Atomics.load(main, 9), 6);
  const slot = block(Atomics.load(main, 11), 1);
  const worker = block(Atomics.load(main, 12), 1);
  const ticks = block(Atomics.load(main, 13), 1);
  const guest = block(Atomics.load(main, 14), 1);
  const dmaRewinds = block(Atomics.load(main, 15), 2);
  const streamRewinds = block(Atomics.load(main, 16), 2);
  const samples = new Uint32Array(new SharedArrayBuffer((1 + capacity * words) * 4));
  return {main, dma, stream, slot, worker, ticks, guest, dmaRewinds, streamRewinds, samples, capacity};
}

// Witness both writers across the entire capture, including restore.
// No individual measurement interval has to make forward progress.
export function observeWriters({worker, guest}) {
  const loop = Atomics.load(worker, 0);
  const cpu = Atomics.load(guest, 0);
  return () => Atomics.load(worker, 0) !== loop && Atomics.load(guest, 0) !== cpu;
}

// Single writer. Read output counts downstream first, so a concurrent
// handoff does not make accepted frames appear to exceed frames offered.
// The epoch protects resets only. A sample can span an ordinary mixer pull.
export function sampleProduction({main, dma, stream, slot, worker, ticks, guest,
  dmaRewinds, streamRewinds, samples, capacity}) {
  const count = Atomics.load(samples, 0);
  if (count >= capacity) return false;
  const at = 1 + count * words;
  const epoch = Atomics.load(main, 1);
  // Keep both stamps. The transition serial distinguishes a return to
  // the same stage from an uninterrupted wait in that stage.
  samples[at + 19] = Atomics.load(main, 10);
  samples[at + 20] = Atomics.load(worker, 0);
  if (!(epoch & resetting)) {
    for (let i = 5; i >= 0; --i) samples[at + 1 + i] = Atomics.load(main, 2 + i);
    for (let i = 0; i < 6; ++i) {
      samples[at + 7 + i] = Atomics.load(dma, i);
      samples[at + 13 + i] = Atomics.load(stream, i);
    }
    samples[at + 27] = Atomics.load(main, 17);
    for (let i = 0; i < 2; ++i) {
      samples[at + 28 + i] = Atomics.load(dmaRewinds, i);
      samples[at + 30 + i] = Atomics.load(streamRewinds, i);
    }
  }
  samples[at + 21] = Atomics.load(ticks, 0);
  samples[at + 22] = Atomics.load(slot, 0);
  samples[at + 23] = Atomics.load(guest, 0);
  samples[at + 24] = Atomics.load(slot, 0);
  samples[at + 25] = Atomics.load(worker, 0);
  samples[at + 26] = Atomics.load(main, 10);
  samples[at] = epoch === Atomics.load(main, 1) ? epoch : resetting;
  Atomics.store(samples, 0, count + 1);
  return true;
}

// Read the timeline first and use its prefix length if playback is live.
// A reset consumes its slot even when the counters could not be sampled.
export function readProduction({samples, capacity}) {
  const count = Atomics.load(samples, 0);
  if (count > capacity) throw Error('Invalid production sample count');
  function fifo(i, rewinds) {
    return {fresh:samples[i], replayed:samples[i + 1], stale:samples[i + 2],
      skipped:samples[i + 3], published:samples[i + 4], dropped:samples[i + 5],
      withheld:samples[rewinds], allowed:samples[rewinds + 1]};
  }
  const records = [];
  for (let n = 0; n < count; ++n) {
    const at = 1 + n * words;
    const epoch = samples[at];
    const before = samples[at + 19], after = samples[at + 26];
    const loop = samples[at + 20], ticks = samples[at + 21] | 0, returned = samples[at + 25];
    const credits = samples[at + 22], guest = samples[at + 23], remaining = samples[at + 24];
    const mode = samples[at + 27];
    if ((loop & 15) > 5 || (returned & 15) > 5 || ticks < -3 || ticks > 2)
      throw Error('Invalid audio worker state');
    if ((guest & 15) > 9) throw Error('Invalid guest stage');
    if (mode > 1) throw Error('Invalid rewind guard');
    if (credits > 2 || remaining > 2) throw Error('Invalid field credits');
    if ((before & 15) >= stageNames.length || (after & 15) >= stageNames.length)
      throw Error('Invalid production stage');
    records.push(epoch & resetting ? null : {
      // Never attribute a guest observation spanning a credit release
      // to either side of the wait.
      stamp:before === after && credits === remaining ? before : null, credits,
      worker:loop === returned ? loop : null, ticks, guest, guarded:mode === 1,
      epoch, pulls:samples[at + 1], requested:samples[at + 2], mixed:samples[at + 3],
      padded:samples[at + 4], handedOff:samples[at + 5], accepted:samples[at + 6],
      dma:fifo(at + 7, at + 28), stream:fifo(at + 13, at + 30)
    });
  }
  return records;
}
