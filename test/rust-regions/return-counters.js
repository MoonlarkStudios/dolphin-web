// SPDX-License-Identifier: GPL-2.0-or-later
// One attempt finishes either at the depth cap or in one of the two
// mutually exclusive caller outcomes after the depth decrement.
const count = n => Number.isSafeInteger(n) && n >= 0;
const complete = ([attempts,cap,accepted,ordinary]) => attempts === cap+accepted+ordinary;

// A caller may still be waiting for a nested callee. Bracket all three
// outcomes with the attempt count and require every attempt to be closed.
export function returnSnapshot(read) {
  if (typeof read !== 'function') throw Error('Missing private return counter reader');
  const values = [0,0,0,0];
  function sample(index) {
    const raw = read(index);
    const n = typeof raw === 'bigint' ? Number(raw) : NaN;
    if (!count(n) || n < values[index]) throw Error('Invalid private return counter');
    values[index] = n;
    return n;
  }
  for (let i=0;i<256;++i) {
    const attempts = sample(0);
    sample(1);
    sample(2);
    sample(3);
    if (attempts === sample(0) && complete(values)) return values;
  }
  throw Error('Private return snapshot drift');
}

function check(values) {
  if (!Array.isArray(values) || values.length !== 4 || Object.keys(values).length !== 4 ||
      ![0,1,2,3].every(i => Object.hasOwn(values,i) && count(values[i])) || !complete(values))
    throw Error('Invalid private return counters');
}

export function returnDifference(before,after) {
  check(before);
  check(after);
  const delta = [0,1,2,3].map(i => after[i]-before[i]);
  check(delta);
  return delta;
}
