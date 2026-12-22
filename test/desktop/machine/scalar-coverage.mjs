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

// One block may contain several disjoint runs. Count its earlier starts
// once, even though each projected operation uses all of those starts.
// An earlier exit can prevent a later run from executing at all.
export function runExposure(items) {
  const owners = new Map(), blocks = new Set();
  const totals = {math:0,loads:0,fused:0,forwarded:0,overwrittenMath:0};
  let starts = 0;
  for (const {row:{id,ordinal,percent,visits},span} of items) {
    owners.set(id,percent);
    const key = id+'/'+ordinal;
    if (!blocks.has(key)) starts += visits;
    blocks.add(key);
    for (const k of Object.keys(totals)) totals[k] += visits*span[k];
  }
  const percent = [...owners.values()].reduce((a,b) => a+b,0);
  if (!(percent >= 0 && percent <= 100.001) ||
      ![starts,...Object.values(totals)].every(n => Number.isSafeInteger(n) && n >= 0))
    throw Error('Invalid scalar run totals');
  return {spans:items.length,owners:owners.size,percent,blocks:blocks.size,starts,...totals};
}

// Replace barriers with an unsupported word for classification only.
// Keep the original positions and emit exclusively from original words.
// The two screens may overlap. Replay identical intervals just once.
export function scalarRunCoverage(rows,classify,emit) {
  const {missing,cold,reached} = scalarRows(rows);
  const candidates = [], refused = [];
  for (const row of reached) {
    const intervals = new Map();
    for (const mode of ['runs','arithmetic']) {
      const masked = row.words.map(w => (w >>> 26) === 52 ||
        (mode === 'arithmetic' && (w >>> 26) === 48) ? 0 : w);
      let end = 0;
      for (const span of classify(masked)) {
        const {start,length,loads,math,stores} = span;
        const words = row.words.slice(start,start+length);
        if (start < end || words.length !== length || stores !== 0 || math+loads !== length ||
            !words.every(w => (w >>> 26) === 59 || (mode === 'runs' && (w >>> 26) === 48)))
          throw Error('Invalid scalar run boundaries');
        end = start+length;
        if (math < 2) continue;
        const key = start+'/'+length;
        if (intervals.has(key)) {
          intervals.get(key).modes.push(mode);
          continue;
        }
        const item = {row,span,modes:[mode]};
        intervals.set(key,item);
        if (length <= 64 && emit(Uint32Array.from(words))) candidates.push(item);
        else refused.push(item);
      }
    }
  }
  return {report:{missing,cold,reached:reached.length},candidates,refused};
}
