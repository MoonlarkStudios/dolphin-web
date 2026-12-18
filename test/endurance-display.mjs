// SPDX-License-Identifier: GPL-2.0-or-later
// Playwright serializes this factory into the demo page. Observe the existing
// direct presenter only in diagnostic runs. Nothing retains individual swaps.
export function observeDisplay(core, canvas) {
  const {presentation} = core;
  const {stats} = presentation;
  const counters = ['frames', 'draws', 'presents', 'dropped', 'missPipe', 'missBg', 'skipDraw'];
  const tags = {new:0, repeat:0, older:0, unknown:0};
  const stop = presentation.observe(kind => {
    if (!Object.hasOwn(tags, kind)) throw Error('Unexpected presentation tag');
    ++tags[kind];
  });

  // The guest counter is safe to read only at the existing field fences.
  // Other counters arrive with presentation messages on the page thread.
  function snapshot() {
    const sample = {...tags};
    for (const name of counters) {
      const value = stats[name] ?? 0;
      if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid display counter');
      sample[name] = value;
    }
    return {sample, xfb:core._GetFrame() >>> 0};
  }
  function delta(before, after) {
    const result = {};
    for (const name of Object.keys(before)) {
      result[name] = after[name] - before[name];
      if (result[name] < 0) throw Error('Display counter decreased');
    }
    return result;
  }

  // Compare only RGB. Neither the image nor a fingerprint leaves the page.
  function differentPixels(a, b) {
    let count = 0;
    for (let i = 0; i < a.length; i += 4)
      if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2]) ++count;
    return count;
  }
  let context;
  function capture() {
    const {width, height} = canvas;
    if (width !== 640 || height !== 480) throw Error('Unexpected WebGPU display dimensions');
    context ??= new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently:true});
    context.drawImage(canvas, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  }

  let before = snapshot();
  let belowThreshold = 0, unchanged = 0, pending, comparison;
  return {
    sample(prior, current, changed, second) {
      if (changed) {
        unchanged = 0;
        pending = undefined;
        return;
      }
      if (differentPixels(prior, current)) ++belowThreshold;
      // At most one full-size pair per window. Keep the pair across a
      // boundary if the fifth unchanged comparison lands on the last sample.
      if (comparison) return;
      if (++unchanged === 5) {
        pending = {second, tags:{...tags}, pixels:capture()};
      } else if (pending) {
        comparison = {from:pending.second, to:second, ...delta(pending.tags, tags),
          changedPixels:differentPixels(pending.pixels, capture())};
        pending = undefined;
      }
    },
    finishWindow() {
      const after = snapshot();
      const counts = delta(before.sample, after.sample);
      if (counts.frames !== counts.new + counts.repeat + counts.older + counts.unknown)
        throw Error('Incomplete presentation observations');
      const result = {xfbOutputs:(after.xfb - before.xfb) >>> 0, ...counts, belowThreshold,
        ...(comparison && {comparison})};
      before = after;
      belowThreshold = 0;
      if (comparison) unchanged = 0;
      comparison = undefined;
      return result;
    },
    stop
  };
}
