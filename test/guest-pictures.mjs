// Test-only bridge to the pinned fork's VI output and swap ring. The CPU
// assigns IDs before queuing each swap. The GPU may complete it several
// fields later. A duplicate is an explicit video decision, never a gap.
const unknown = 0xffffffff;
const word = x => (x >>> 0) === x;

function readSwaps(words) {
  if (!Array.isArray(words) || !words.length || words.length % 5 || !words.every(word))
    throw Error('Missing or invalid guest swap ring');
  const records = [];
  let total = 0;
  for (let i = 0; i < words.length; i += 5) {
    const [seq, vi, behind, bytes, flags] = words.slice(i, i + 5);
    // The first capture fits without wrapping. An odd sequence denotes
    // a write in progress. Unknown FIFO data cannot establish zero lag.
    if (seq !== 2 * (records.length + 1) || !vi || (i && vi !== records.at(-1).vi + 1))
      throw Error('Missing or reordered guest swap');
    if (behind === unknown || bytes === unknown || flags > 2 || (flags === 2 && !behind))
      throw Error('Unknown FIFO distance or invalid guest swap flags');
    const fresh = flags === 1;
    if (fresh) ++total;
    records.push({vi, total, fresh, held:flags === 2, behind, bytes});
  }
  return records;
}

export function pictureIntervals({boundaries, swaps, targets, swapCopies}, intervals, samples, period,
  scanouts = false) {
  if (!Array.isArray(boundaries) || boundaries.length !== 5 * (intervals.length + 1) ||
      !boundaries.every(n => Number.isSafeInteger(n) && n >= 0))
    throw Error('Invalid guest picture boundaries');
  const records = readSwaps(swaps);
  if (scanouts && (!Array.isArray(targets) || targets.length !== intervals.length + 1 ||
      !Array.isArray(swapCopies) || swapCopies.length !== records.length ||
      swapCopies.some((v, i) => !word(v) || v === unknown || (i > 0 && v < swapCopies[i - 1]))))
    throw Error('Incomplete guest scanout observations');
  const first = records[0].vi;
  let prior, blocksInPeriod = 0;
  let minimum = 0, maximum = Infinity;
  const result = [];
  for (let i = 0; i <= intervals.length; ++i) {
    const [vi, head, blocks, idle, copies] = boundaries.slice(i * 5, i * 5 + 5);
    if (![vi, head, blocks, copies].every(word) || head > records.length ||
        vi < first || vi < first + head - 1 ||
        (prior && (vi < prior.vi || vi > prior.vi + 1 || head < prior.head ||
          copies < prior.copies || idle < prior.idle)))
      throw Error('Invalid guest picture clock or counter');
    if (i) {
      const delta = (blocks - prior.blocks) >>> 0;
      blocksInPeriod += delta;
      const swap = vi === prior.vi ? undefined : records[vi - first];
      const slot = vi - first;
      // A swap can finish several CPU fields later. Pair by the source VI
      // and use the preceding swap, including the warmup prefix, as baseline.
      if (scanouts && (!swap || slot < 1 || ![1,2].includes(targets[i]) ||
          (head && swapCopies[head - 1] > copies)))
        throw Error('Invalid guest scanout or copy clock');
      let kind = vi === prior.vi ? 'noOutput' : 'pending';
      if (swap) kind = swap.fresh ? 'fresh' : 'duplicate';
      result.push({...intervals[i - 1], picture:{kind, blocks:delta, idle:idle - prior.idle,
        copies:copies - prior.copies,
        ...(scanouts && {sameTarget:targets[i] === 2, betweenSwaps:swapCopies[slot] - swapCopies[slot - 1]}),
        ...(swap && {held:swap.held, behind:swap.behind,
          bytes:swap.bytes, late:vi >= first + head})}});
    }
    if (i % period === 0) {
      const sample = samples[i / period];
      const previous = samples[i / period - 1];
      if (blocks !== sample.blocks || (i && blocksInPeriod !== ((blocks - previous.blocks) >>> 0)))
        throw Error('Guest picture block count disagrees with period');
      blocksInPeriod = 0;
      // The presenter counts fresh pictures before publishing the swap.
      // Only a fresh swap or an unresolved tail VI can explain an advance
      // beyond this head. One pre-capture offset must fit all boundaries.
      const published = head ? records[head - 1].total : 0;
      const last = records.at(-1);
      const possible = vi > last.vi ? last.total + (vi - last.vi) : records[vi - first].total;
      maximum = Math.min(maximum, sample.newPresents - published);
      minimum = Math.max(minimum, sample.newPresents - possible);
      if (minimum > maximum) throw Error('Guest swaps disagree with fresh-picture counters');
    }
    prior = {vi, head, blocks, idle, copies};
  }
  if (prior.head !== records.length) throw Error('Incomplete guest swap capture');
  return result;
}
