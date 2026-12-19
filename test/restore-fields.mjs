// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into the page only for the regular worker's fields diagnostic.
// The CPU timestamps valid VI outputs in a process-lifetime seqlock ring.
// The browser samples producer work at existing callbacks, on the same
// host clock as emscripten_get_now(). Never arm capture (it flushes the GPU).
export function armRestoreFields() {
  const core = window.EJS_emulator.Module;
  const now = () => performance.timeOrigin + performance.now();
  const samples = [];
  let read, generation, head, capacity, words, view, ack, failed = false;

  function begin(snapshot) {
    const ptr = core._DolphinWeb_HarnessViRing() >>> 0;
    capacity = core._DolphinWeb_HarnessViRingCapacity();
    if (!ptr || ptr % 8 || capacity !== 8192 || core._DolphinWeb_HarnessEnabled() !== 0 ||
        core._DolphinWeb_HarnessCaptureState() !== 0) throw Error('Invalid or busy VI ring');
    words = new Uint32Array(core.HEAPU8.buffer, ptr, capacity * 8);
    view = new DataView(words.buffer, ptr, words.byteLength);
    head = core._DolphinWeb_HarnessViRingHead() >>> 0;
    generation = core._DolphinWeb_HarnessLoadGeneration() >>> 0;
    core._DolphinWeb_HarnessEnable(1);
    read = snapshot;
  }

  function sample(audio) {
    if (!read || failed) return;
    if (samples.length >= 4096) { failed = true; return; }
    const from = now(), values = read(), to = now();
    const last = samples.at(-1);
    if (!(Number.isFinite(from) && Number.isFinite(to) && from <= to &&
        Number.isFinite(audio) && (!last || (from >= last.to && audio >= last.audio)))) failed = true;
    samples.push({from, to, audio, values});
    return values;
  }

  // Read the ring only once the passive prefix has finished. The initial
  // guest drain can publish entries from the previous timeline.
  function finish(end) {
    sample(end);
    const count = (core._DolphinWeb_HarnessViRingHead() - head) >>> 0;
    if (failed || count > capacity || ((core._DolphinWeb_HarnessLoadGeneration() - generation) >>> 0) !== 1)
      throw Error('Invalid VI observation');
    const scanouts = [];
    for (let i = 0; i < count; ++i) {
      const index = (head + i) >>> 0, slot = (index % capacity) * 8;
      const expected = (2 * index + 2) >>> 0;
      if (Atomics.load(words, slot) !== expected) throw Error('Incomplete VI entry');
      const at = view.getFloat64(slot * 4 + 8, true);
      const vi = Atomics.load(words, slot + 6);
      if (Atomics.load(words, slot) !== expected || !Number.isFinite(at)) throw Error('Invalid VI entry');
      if (at < samples[0].from && !scanouts.length) continue;
      // The CPU can publish a scanout after the last browser sample.
      if (at > samples.at(-1).to) break;
      if (vi !== scanouts.length + 1) throw Error('Unexpected VI ordinal');
      scanouts.push(at);
    }
    if (scanouts.length < 4) throw Error('Incomplete VI observation');
    return {samples:samples.slice(), ack, scanouts};
  }

  window.restoreFields = {
    begin, sample, finish,
    ack(audio) { ack = now(); return sample(audio); },
    stop() {
      delete window.restoreFields;
      if (read) core._DolphinWeb_HarnessEnable(0);
      read = words = view = undefined;
      samples.length = 0;
    }
  };
}

const round = ms => Math.round(ms * 100) / 100;

// Reduce bounded timing data on the local runner. Adjacent scanouts can
// share a bracket, so never sum the observations.
export function fieldReport({samples, ack, scanouts}, keys, {start, ack:audioAck, end:audioEnd, gap}) {
  if (!Array.isArray(samples) || samples.length < 3 || samples.length > 4096 ||
      !Array.isArray(scanouts) || scanouts.length < 4 || scanouts.length > 8192 ||
      samples[0].audio !== start || samples.at(-1).audio !== audioEnd ||
      !Number.isFinite(ack) || samples[0].to > ack ||
      !samples.some(s => s.audio === audioAck && s.from >= ack))
    throw Error('Invalid VI baseline');
  for (const [i, {from, to, audio, values}] of samples.entries()) {
    if (![from, to, audio].every(Number.isFinite) || from > to ||
        (i && (samples[i-1].to > from || samples[i-1].audio > audio)) ||
        !Array.isArray(values) || values.length !== keys.length ||
        keys.some((_, k) => values[k] !== (values[k] >>> 0))) throw Error('Invalid VI work sample');
  }
  const reset = samples[0];
  const selected = ['texDecodeUs', 'texCopyPushUs', 'shaderCompiles', 'pipelineMisses',
    'pipelineUs', 'xlatGlslangUs', 'xlatNagaUs', 'xlatPushUs'];
  function delta(a, b) {
    return Object.fromEntries(selected.map(key => {
      const i = keys.indexOf(key);
      return [key, (b.values[i] - a.values[i]) >>> 0];
    }));
  }
  function work(sample, wall) {
    return {atMs:round(wall - ack), audioMs:round((sample.audio - audioAck) * 1000), ...delta(reset, sample)};
  }
  const stalls = [];
  let longestVi = null, longest = -1;
  for (const [i, at] of scanouts.entries()) {
    const previous = i ? scanouts[i-1] : reset.from;
    if (!Number.isFinite(at) || at < previous || at > samples.at(-1).to) throw Error('Invalid VI timing');
    if (!i || previous <= ack || at >= samples.at(-1).from) continue;
    if (at - previous > 50) stalls.push(i);
    if (at - previous > longest) {
      longest = at - previous;
      longestVi = {fromVi:i, offsetMs:round(previous - ack), durationMs:round(longest)};
    }
  }
  const fields = scanouts.slice(0, 4).map((at, i) => {
    // Exclude reads straddling the scanout, even within one clock quantum.
    const before = samples.findLast(s => s.to < at);
    const after = samples.find(s => s.from > at);
    if (!before || !after) throw Error('Unbracketed VI output');
    return {vi:i+1, atMs:round(at - ack), intervalMs:round(at - (i ? scanouts[i-1] : reset.from)),
      before:work(before, before.to), after:work(after, after.from)};
  });
  return {fields, longestVi, viStalls:longestVi && stallReport(stalls, scanouts, samples, longestVi, delta),
    largestGap:gap && gapReport(gap, samples, scanouts, ack, audioAck, delta)};
}

function bounds(inner, outer) {
  if (inner && Object.keys(inner).some(k => inner[k] > outer[k])) throw Error('Inconsistent VI work bounds');
  return {inner, outer};
}

// Each range is a pair of snapshot indices. Difference the endpoints
// only after merging overlapping outer ranges, so a counter increment
// crossing multiple VI boundaries can enter the upper bound just once.
function stallReport(stalls, scanouts, samples, longestVi, delta) {
  const inside = [], outside = [];
  let before = 0, after = 0, duration = 0, longest = null;
  function bracket(at) {
    while (before + 1 < samples.length && samples[before + 1].to < at) ++before;
    while (after < samples.length && samples[after].from <= at) ++after;
    if (samples[before].to >= at || after === samples.length) throw Error('Unbracketed VI stall');
    return {before, after};
  }
  function sum(ranges, inner) {
    if (!ranges.length) return null;
    const total = {};
    let span = 0;
    for (const [first, last] of ranges) {
      const a = samples[first], b = samples[last];
      span += inner ? b.from - a.to : b.to - a.from;
      for (const [key, value] of Object.entries(delta(a, b))) total[key] = (total[key] ?? 0) + value;
    }
    return {spanMs:round(span), ...total};
  }
  for (const i of stalls) {
    const start = scanouts[i-1], end = scanouts[i];
    duration += end - start;
    const a = bracket(start), b = bracket(end);
    // An observation tied with or straddling either edge cannot prove
    // that its increments completed strictly inside this one stall.
    const inner = samples[a.after].to < samples[b.before].from ? [a.after, b.before] : null;
    const outer = [a.before, b.after];
    if (inner) inside.push(inner);
    if (i === longestVi.fromVi) longest = {...longestVi,
      ...bounds(inner && sum([inner], true), sum([outer], false))};
    const last = outside.at(-1);
    if (last && outer[0] <= last[1]) last[1] = outer[1];
    else outside.push(outer);
  }
  return {count:stalls.length, durationMs:round(duration), withInner:inside.length, longest,
    ...bounds(sum(inside, true), sum(outside, false))};
}

// Audio is read before the counter snapshot. The next callback is its
// upper audio bound. Use strict comparisons on both sides of the gap, so
// a whole clock quantum on the edge stays ambiguous. Reset precedes the
// acknowledgement, and the last sample follows the final audio read.
function gapReport({start, end, ...activity}, samples, scanouts, ack, audioAck, delta) {
  const left = samples.findLastIndex(s => s.audio < start);
  const right = samples.findLastIndex(s => s.audio < end);
  const outerA = samples[Math.max(0, left - 1)];
  const outerB = samples.find(s => s.audio > end) ?? samples.at(-1);
  const innerA = samples.find(s => s.audio > start);
  const innerB = samples[right - 1];
  let viInside = 0, possible = 0;
  const inner = innerA && innerB && innerA.to < innerB.from ?
    {spanMs:round(innerB.from - innerA.to), ...delta(innerA, innerB)} : null;
  const outer = {spanMs:round(outerB.to - outerA.from), ...delta(outerA, outerB)};
  for (const at of scanouts) {
    if (at < ack || at < outerA.from || at > outerB.to) continue;
    ++possible;
    if (inner && innerA.to < at && at < innerB.from) ++viInside;
  }
  return {offsetMs:round((start - audioAck) * 1000), durationMs:round((end - start) * 1000), ...activity,
    viInside, viAmbiguous:possible - viInside, ...bounds(inner, outer)};
}
