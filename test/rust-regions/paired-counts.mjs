// SPDX-License-Identifier: GPL-2.0-or-later
// Probe-only counters. Keep the 51-instruction population separate.
const names = ['hot', 'cold', 'fallback', 'interpreted'];
const count = n => Number.isSafeInteger(n) && n >= 0;

export function pairedDifference(before, after) {
  if (![before, after].every(a => Array.isArray(a) && a.length === 8 && a.every(count)))
    throw Error('Invalid paired counter window');
  const result = {large:{}};
  for (const [i, name] of names.entries()) {
    const small = after[i] - before[i];
    const large = after[i+4] - before[i+4];
    if (!count(small) || !count(large) || !count(small + large)) throw Error('Invalid paired delta');
    result.large[name] = large;
    result[name] = small + large;
  }
  return result;
}

export function checkPairedHits({rustPaired:p, rustHits}) {
  if (!p?.large || Object.keys(p).length !== 5 || Object.keys(p.large).length !== 4 ||
      !names.every(k => count(p[k]) && count(p.large[k]) && p.large[k] <= p[k]) ||
      !p.large.hot || !count(rustHits) || p.hot + p.cold !== rustHits)
    throw Error('Invalid paired executions');
}
