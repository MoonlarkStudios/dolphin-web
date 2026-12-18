// Worker timestamp of the actual canvas submission. Distinct XFB tags are
// a different signal from image changes sampled by the browser.
export function frameCoverage({from, to, frames}) {
  const counts = {new:0, repeat:0, older:0, unknown:0};
  if (!Number.isFinite(to - from) || to <= from) throw Error('Missing presentation window');
  const gaps = [];
  let previous = from, lastNew = from;
  for (const {kind, at} of frames) {
    if (!Number.isFinite(at) || !Object.hasOwn(counts, kind)) throw Error('Invalid presentation');
    if (at < from || at > to) continue;
    if (at < previous) throw Error('Non-monotonic presentation clock');
    previous = at;
    ++counts[kind];
    if (kind === 'new') {
      gaps.push(at - lastNew);
      lastNew = at;
    }
  }
  if (counts.older) throw Error('Missing or out-of-order tagged frames');
  gaps.push(to - lastNew);
  gaps.sort((a,b) => a-b);
  const round = n => Math.round(n * 100) / 100;
  return {...counts, newHz:round(counts.new * 1000 / (to - from)),
    p95Ms:round(gaps[Math.ceil(.95 * gaps.length) - 1]), p99Ms:round(gaps[Math.ceil(.99 * gaps.length) - 1]),
    longestMs:round(gaps.at(-1)), over50Ms:gaps.filter(n => n > 50).length};
}

export function summarizePresentation(sample) {
  const result = frameCoverage(sample);
  if (!result.new) throw Error('Missing or out-of-order tagged frames');
  return result;
}
