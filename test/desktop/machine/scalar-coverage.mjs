// SPDX-License-Identifier: GPL-2.0-or-later
// Offline only. Use the Rust emitter itself for plan admission. A more
// permissive continuation is a sensitivity estimate, never a rewrite.
import {scalarSuffix} from '../../rust-regions/scalar-prefix.js';
import {scalarExposure,scalarRows} from './scalar-spans.mjs';

function longest(words,classify,emit) {
  if ((words[0] >>> 26) !== 48) return null;
  const first = classify(words)[0];
  if (!first || first.start || first.math < 2) return null;
  // A maximal decoded span can contain trailing loads, stores or fused
  // operations. Try each arithmetic boundary until Rust admits one.
  for (let n = Math.min(64,first.length);n >= 3;--n) {
    if ((words[n-1] >>> 26) !== 59) continue;
    const prefix = words.slice(0,n);
    if (!emit(Uint32Array.from(prefix))) continue;
    const [s] = classify(prefix);
    if (!s || s.start || s.length !== n || s.math < 2 || s.inputs || s.stores || s.fused)
      throw Error('Scalar planner and classifier disagree');
    return s;
  }
  return null;
}

export function scalarCoverage(rows,classify,emit) {
  const {missing,cold,reached} = scalarRows(rows);
  const flexible = [], candidates = [];
  for (const row of reached) {
    const {words} = row;
    const span = longest(words,classify,emit);
    if (!span) continue;
    const item = {row,span};
    flexible.push(item);
    if (span.length+2 === words.length && scalarSuffix(words.at(-2),words.at(-1))) candidates.push(item);
  }
  return {report:{missing,cold,reached:reached.length,flexible:scalarExposure(flexible),
    strict:scalarExposure(candidates)},candidates};
}
