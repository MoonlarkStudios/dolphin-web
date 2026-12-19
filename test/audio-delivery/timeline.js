// SPDX-License-Identifier: GPL-2.0-or-later
// One processor writes an append-only timeline. The page can snapshot any
// published prefix without pausing the audio thread. Keep the frame clock
// as a double so it cannot wrap at 2^32 frames. Never store PCM here.
const headerBytes = 2 * Int32Array.BYTES_PER_ELEMENT;
const fields = 8;
const recordBytes = fields * Float64Array.BYTES_PER_ELEMENT;
const maxRecords = 131072;

function checkedCapacity(value) {
  if (!Number.isInteger(value) || value < 1 || value > maxRecords)
    throw Error('Invalid audio timeline capacity');
  return value;
}

// 32 seconds at 48 kHz even with 64-frame render quanta.
export function createTimeline(capacity = 24000) {
  return new SharedArrayBuffer(headerBytes + checkedCapacity(capacity) * recordBytes);
}

export class Timeline {
  constructor(buffer) {
    if (!(buffer instanceof SharedArrayBuffer)) throw Error('Expected a shared audio timeline');
    this.capacity = checkedCapacity((buffer.byteLength - headerBytes) / recordBytes);
    this.header = new Int32Array(buffer, 0, 2);
    this.values = new Float64Array(buffer, headerBytes);
  }

  // played counts the rendered prefix before any silence due to starvation.
  // The processor owns the meaning of flags, depth and epoch.
  write(frame, frames, signal, flags = 0, played = frames, depth = 0, epoch = 0, reportedFrame = frame) {
    const count = Atomics.load(this.header, 0);
    if (count >= this.capacity) {
      Atomics.store(this.header, 1, 1);
      return false;
    }
    const at = count * fields;
    this.values[at] = frame;
    this.values[at + 1] = frames;
    this.values[at + 2] = signal ? 1 : 0;
    this.values[at + 3] = flags;
    this.values[at + 4] = played;
    this.values[at + 5] = depth;
    this.values[at + 6] = epoch;
    this.values[at + 7] = reportedFrame;
    Atomics.store(this.header, 0, count + 1);
    return true;
  }
}

export function readTimeline(buffer) {
  const {header, values, capacity} = new Timeline(buffer);
  const overflow = Boolean(Atomics.load(header, 1));
  const count = Atomics.load(header, 0);
  if (count < 0 || count > capacity) throw Error('Invalid audio timeline count');
  const records = [];
  for (let i = 0; i < count * fields; i += fields) {
    records.push({frame:values[i], frames:values[i + 1], signal:Boolean(values[i + 2]),
      flags:values[i + 3], played:values[i + 4], depth:values[i + 5], epoch:values[i + 6],
      ...(values[i + 7] !== values[i] && {reportedFrame:values[i + 7]})});
  }
  return {records, overflow};
}

export function signalOf(channels) {
  for (let c = 0; c < channels.length; ++c) {
    const samples = channels[c];
    for (let i = 0; i < samples.length; ++i)
      if (Math.abs(samples[i]) > 1e-5) return true;
  }
  return false;
}
