// SPDX-License-Identifier: GPL-2.0-or-later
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
const empty = () => ({fields:0, edge:zero(edges), target:zero(targets), match:zero(matches),
  pre:sample(), atVi:sample(), candidates:sample()});

function check(valid) {
  if (!valid) throw Error('Inconsistent FIFO deadline diagnostic');
}

// A later sample cannot undo retirement or submission. Likewise the copy
// precedes its interrupt request, including when both occupy one chunk.
function progress(first, second) {
  return (!first || !second) || ((first !== 1 || second === 1) && (first !== 2 || second !== 4));
}

export function summarizeDeadline({deadline, leadHalfLines, xfb}, intervals, thread) {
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
    }
  }
  return validateDeadline({...thread, deadline:result});
}

function partition(data, keys, n) {
  check(data && keys.every(key => count(data[key])) && keys.reduce((s, k) => s + data[k], 0) === n);
}

export function validateDeadline({deadline, vi, xfb}) {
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
  }
  check(deadline.fresh.target.opening + deadline.duplicate.target.opening === 1);
  return deadline;
}
