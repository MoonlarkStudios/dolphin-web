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
    const reset = samples[0], points = [];
    for (let i = 0; i < count && points.length < 4; ++i) {
      const index = (head + i) >>> 0, slot = (index % capacity) * 8;
      const expected = (2 * index + 2) >>> 0;
      if (Atomics.load(words, slot) !== expected) throw Error('Incomplete VI entry');
      const at = view.getFloat64(slot * 4 + 8, true);
      const vi = Atomics.load(words, slot + 6);
      if (Atomics.load(words, slot) !== expected || !Number.isFinite(at)) throw Error('Invalid VI entry');
      if (at < reset.from && !points.length) continue;
      if (vi !== points.length + 1) throw Error('Unexpected VI ordinal');
      // Exclude reads straddling the scanout, even within one clock quantum.
      const before = samples.findLast(s => s.to < at);
      const after = samples.find(s => s.from > at);
      if (!before || !after) throw Error('Unbracketed VI output');
      points.push({vi, at, before, after});
    }
    if (points.length !== 4) throw Error('Incomplete VI observation');
    return {reset, ack, end:samples.at(-1).to, points};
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

// Keep only relative times and cumulative work since reset. Adjacent
// scanouts can share a bracket, so never sum the observations.
export function fieldReport({reset, ack, end, points}, keys, start, audioAck, audioEnd) {
  function valid({from, to, audio, values}) {
    return [from, to, audio].every(Number.isFinite) &&
      reset.from <= from && from <= to && to <= end && start <= audio && audio <= audioEnd &&
      Array.isArray(values) && values.length === keys.length &&
      keys.every((_, i) => values[i] === (values[i] >>> 0));
  }
  if (!Array.isArray(points) || points.length !== 4 || !valid(reset) || reset.audio !== start ||
      ![ack, end].every(Number.isFinite) || !(reset.to <= ack && ack <= end))
    throw Error('Invalid VI baseline');
  const round = ms => Math.round(ms * 100) / 100;
  const selected = ['texDecodeUs', 'texCopyPushUs', 'shaderCompiles', 'pipelineMisses',
    'pipelineUs', 'xlatGlslangUs', 'xlatNagaUs', 'xlatPushUs'];
  function work({audio, values}, wall) {
    return {atMs:round(wall - ack), audioMs:round((audio - audioAck) * 1000),
      ...Object.fromEntries(selected.map(key => {
        const i = keys.indexOf(key);
        return [key, (values[i] - reset.values[i]) >>> 0];
      }))};
  }
  let previous = reset.from;
  return Array.from(points, ({vi, at, before, after}, index) => {
    if (!valid(before) || !valid(after)) throw Error('Invalid VI work sample');
    if (vi !== index + 1 || !Number.isFinite(at) || !(previous <= at && before.to < at &&
        at < after.from && before.audio <= after.audio)) throw Error('Invalid VI timing');
    const intervalMs = round(at - previous);
    previous = at;
    return {vi, atMs:round(at - ack), intervalMs,
      before:work(before, before.to), after:work(after, after.from)};
  });
}
