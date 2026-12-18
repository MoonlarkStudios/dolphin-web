// SPDX-License-Identifier: GPL-2.0-or-later
import {summarizeHandoff, validateHandoff} from './guest-handoff.mjs';
export {preViBudget} from './guest-handoff.mjs';

// Mirrors guest-deadline.h. Each matched copy has a separate token result.
// "Queued" requires proof of submission AND room for a currently decoding
// chunk before this one. "Retired" describes software FIFO progress only.
const edges = ['noVi', 'multipleVi', 'noLead', 'excluded', 'candidate'];
const targets = ['opening', 'current', 'following', 'unchanged', 'tail'];
const matches = ['noTarget', 'noCopy', 'manyCopies', 'noRequest', 'shared', 'unique'];
const stages = ['unavailable', 'retired', 'queued', 'uncertain', 'later'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const zero = keys => Object.fromEntries(keys.map(key => [key, 0]));
const sample = () => ({copy:zero(stages), token:zero(stages)});
const transitions = () => ({copy:{fields:0, ...zero(stages)}, token:{fields:0, ...zero(stages)}});
const empty = () => ({fields:0, edge:zero(edges), target:zero(targets), match:zero(matches),
  pre:sample(), atVi:sample(),
  candidates:{...sample(), fromQueued:{current:transitions(), following:transitions()}}});

function check(valid) {
  if (!valid) throw Error('Inconsistent FIFO deadline diagnostic');
}

// A later sample cannot undo retirement or submission. Likewise the copy
// precedes its interrupt request, including when both occupy one chunk.
function progress(first, second) {
  return (!first || !second) || ((first !== 1 || second === 1) && (first !== 2 || second !== 4));
}

export function summarizeDeadline(recording, intervals, thread, preViUs, wallMs) {
  const {deadline, leadHalfLines, xfb} = recording;
  check(Array.isArray(deadline) && deadline.length === 8 * intervals.length && deadline.every(count));
  const result = {leadHalfLines, fresh:empty(), duplicate:empty()};
  for (const [i, {picture:p}] of intervals.entries()) {
    const [id, edge, target, match, copy, token, copyVi, tokenVi] = deadline.slice(i * 8, i * 8 + 8);
    const next = xfb[i * 4 + 3], prior = xfb[i * 4 - 1];
    const expected = !i ? 'opening' : prior !== 5 ? 'current' : next === 6 ? 'tail' :
      next === 5 ? 'unchanged' : 'following';
    const changed = target === 1 || target === 2;
    check(id === xfb[i * 4] && edges[edge] && targets[target] === expected && matches[match] &&
      Boolean(match) === changed && (!changed || (match === 1) === ((target === 1 ? prior : next) === 0)));
    check(progress(copy, copyVi) && progress(token, tokenVi) &&
      progress(token, copy) && progress(tokenVi, copyVi));
    const group = result[p.kind];
    ++group.fields;
    ++group.edge[edges[edge]];
    ++group.target[expected];
    ++group.match[matches[match]];
    for (const [point, c, t, sampled] of [[group.pre, copy, token, edge >= 3],
      [group.atVi, copyVi, tokenVi, edge >= 2]]) {
      check(stages[c] && stages[t] && Boolean(c) === (sampled && match >= 3) &&
        Boolean(t) === (sampled && match === 5));
      ++point.copy[stages[c]];
      ++point.token[stages[t]];
    }
    if (edge === 4) {
      ++group.candidates.copy[stages[copy]];
      ++group.candidates.token[stages[token]];
      // Pair only this field's queued chunks with its own VI sample.
      // Following is the hypothesized target after a held base. Current
      // is the selected target on a change. Only unique tokens have timing.
      for (const [key, before, at] of [['copy', copy, copyVi], ['token', token, tokenVi]]) {
        if (stages[before] !== 'queued') continue;
        const row = group.candidates.fromQueued[expected][key];
        ++row.fields;
        ++row[stages[at]];
      }
    }
  }
  if (preViUs !== undefined || recording.handoff !== undefined)
    result.handoff = summarizeHandoff(recording, intervals, preViUs);
  return validateDeadline({...thread, deadline:result}, preViUs, wallMs);
}

function partition(data, keys, n) {
  check(data && keys.every(key => count(data[key])) && keys.reduce((s, k) => s + data[k], 0) === n);
}

function validateTransitions({candidates, pre, atVi, target}) {
  for (const key of ['copy', 'token']) {
    const totals = zero(stages);
    for (const name of ['current', 'following']) {
      const row = candidates.fromQueued?.[name]?.[key];
      check(count(row?.fields) && row.fields <= target[name]);
      partition(row, stages, row.fields);
      check(!row.unavailable && !row.later);
      for (const stage of stages) totals[stage] += row[stage];
    }
    partition(totals, stages, candidates[key].queued);
    // Prior retirements remain retired and are disjoint from queued work.
    check(totals.retired + pre[key].retired <= atVi[key].retired &&
      totals.queued <= atVi[key].queued && totals.uncertain <= atVi[key].uncertain);
  }
}

export function validateDeadline({deadline, vi, xfb}, preViUs, wallMs) {
  check(deadline?.leadHalfLines === 8);
  for (const name of ['fresh', 'duplicate']) {
    const g = deadline[name];
    check(g && count(g.fields) && g.fields === vi?.[name]?.fields && g.fields === xfb?.[name]?.fields);
    const {fields, edge, target, match} = g;
    partition(edge, edges, fields);
    partition(target, targets, fields);
    partition(match, matches, fields);
    check(edge.noVi === vi[name].noVi && edge.multipleVi === vi[name].multipleVi &&
      target.tail <= xfb[name].next.tail && target.unchanged <= xfb[name].next.same &&
      target.opening + target.unchanged + target.tail === match.noTarget);
    for (const [point, n, observed] of [[g.pre, fields, edge.excluded + edge.candidate],
      [g.atVi, fields, fields - edge.noVi - edge.multipleVi], [g.candidates, edge.candidate, edge.candidate]]) {
      for (const key of ['copy', 'token']) {
        partition(point?.[key], stages, n);
        const usable = match.unique + (key === 'copy' ? match.noRequest + match.shared : 0);
        const seen = n - point[key].unavailable;
        check(seen <= observed && seen <= usable && seen >= observed + usable - fields);
        if (point === g.candidates) check(stages.every(k => point[key][k] <= g.pre[key][k]));
      }
      check(point.copy.unavailable <= point.token.unavailable && point.copy.retired >= point.token.retired);
    }
    validateTransitions(g);
  }
  check(deadline.fresh.target.opening + deadline.duplicate.target.opening === 1);
  if (preViUs !== undefined || deadline.handoff !== undefined) validateHandoff(deadline, preViUs, wallMs);
  return deadline;
}
