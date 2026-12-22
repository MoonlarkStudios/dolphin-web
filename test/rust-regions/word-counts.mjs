// SPDX-License-Identifier: GPL-2.0-or-later
// Separate marker for each block. Entry refusals exclude ordinary
// depth-zero continuations to the original dispatcher.
const count = n => Number.isSafeInteger(n) && n >= 0;

export function wordDifference(before, after) {
  if (![before, after].every(a => Array.isArray(a) && a.length === 3 && a.every(count)))
    throw Error('Invalid word return snapshots');
  const [first, second, fallback] = after.map((v,i) => v - before[i]);
  if (![first, second, fallback, first+second].every(count))
    throw Error('Invalid word return delta');
  return {first, second, fallback};
}

export function checkWordHits({rustWord:p, rustHits}) {
  if (!p || Object.keys(p).length !== 3 ||
      ![p.first, p.second, p.fallback, rustHits].every(count) ||
      !p.first || !p.second || p.first + p.second !== rustHits)
    throw Error('Invalid word return executions');
}
