// Worker timestamp of the actual canvas submission. Distinct XFB tags are
// a different signal from image changes sampled by the browser.
export function frameCoverage({from, to, frames}, {extended = false} = {}) {
  const counts = {new:0, repeat:0, older:0, unknown:0};
  if (!Number.isFinite(to - from) || to <= from) throw Error('Missing presentation window');
  const gaps = [];
  let previous = from, lastNew = from;
  let longest = -1, longestStart = from, longestSubmission = 0;
  let repeats = 0, repeatsDuringLongest = 0;
  function finish(at) {
    const gap = at - lastNew;
    gaps.push(gap);
    if (gap > longest) {
      longest = gap;
      longestStart = lastNew;
      repeatsDuringLongest = repeats;
    }
    repeats = 0;
    lastNew = at;
  }
  for (const {kind, at} of frames) {
    if (!Number.isFinite(at) || !Object.hasOwn(counts, kind)) throw Error('Invalid presentation');
    if (at < from || at > to) continue;
    if (at < previous) throw Error('Non-monotonic presentation clock');
    longestSubmission = Math.max(longestSubmission,at - previous);
    previous = at;
    ++counts[kind];
    if (kind === 'repeat') ++repeats;
    if (kind === 'new') finish(at);
  }
  if (counts.older) throw Error('Missing or out-of-order tagged frames');
  finish(to);
  gaps.sort((a,b) => a-b);
  const round = n => Math.round(n * 100) / 100;
  const percentile = p => round(gaps[Math.ceil(p * gaps.length) - 1]);
  return {...counts, newHz:round(counts.new * 1000 / (to - from)),
    ...(extended && {p50Ms:percentile(.5), p999Ms:percentile(.999),
      longestStartMs:round(longestStart-from),repeatsDuringLongest,
      longestSubmissionMs:round(Math.max(longestSubmission,to-previous))}),
    p95Ms:percentile(.95), p99Ms:percentile(.99),
    longestMs:round(gaps.at(-1)), over50Ms:gaps.filter(n => n > 50).length};
}

export function summarizePresentation(sample, options) {
  const result = frameCoverage(sample, options);
  if (!result.new) throw Error('Missing or out-of-order tagged frames');
  return result;
}
