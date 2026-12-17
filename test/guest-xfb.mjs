// SPDX-License-Identifier: GPL-2.0-or-later
// Mirrors guest_xfb::Relation. "after" follows the current base to the
// end of capture. "next" tests a changed base only between the previous
// and following swaps. Both compare against the current VI's FIFO sample.
const after = ['missing', 'queued', 'uncertain', 'later'];
const next = [...after, 'bySwap', 'same', 'tail'];
const count = value => Number.isSafeInteger(value) && value >= 0;

function check(condition) {
  if (!condition) throw Error('Inconsistent XFB copy diagnostic');
}

const zeros = keys => Object.fromEntries(keys.map(key => [key, 0]));
const empty = () => ({fields:0, matched:0, otherOnly:0, noCopy:0, after:zeros(after), next:zeros(next)});

// Use the already reconciled VI identities and swap counters. The raw
// classifications are discarded here, along with the rest of the ring.
export function summarizeXfb({xfb:words, boundaries}, intervals, thread) {
  const xfb = {fresh:empty(), duplicate:empty()};
  check(Array.isArray(words) && words.length === intervals.length * 4 && words.every(count));
  for (const [i, {picture:p}] of intervals.entries()) {
    const [vi, matched, following, target] = words.slice(i * 4, i * 4 + 4);
    const f = after[following], n = next[target];
    const subsequent = intervals[i + 1]?.picture;
    check(vi === boundaries[(i + 1) * 5] && matched <= p.betweenSwaps && f && n);
    if (!subsequent) check(f === 'missing' && n === 'tail');
    else {
      check(n !== 'tail' && (!subsequent.sameTarget || n === 'same'));
      // The native "same" compares bases only. VI equality additionally
      // requires equal geometry. A different base can match by this swap
      // only when at least one copy didn't target the current XFB.
      const nextMatches = words[(i + 1) * 4 + 1];
      if (n === 'bySwap') check(p.betweenSwaps > matched);
      else if (n === 'same') check((f === 'missing') ===
        (!nextMatches && after[words[(i + 1) * 4 + 2]] === 'missing'));
      else check((n === 'missing') === !nextMatches);
    }
    check(p.kind === 'fresh' || p.kind === 'duplicate');
    const group = xfb[p.kind];
    ++group.fields;
    ++group[matched ? 'matched' : p.betweenSwaps ? 'otherOnly' : 'noCopy'];
    ++group.after[f];
    ++group.next[n];
  }
  return validateXfb({...thread, xfb});
}

// Also usable when checking saved reports, without the private capture.
export function validateXfb({xfb, pictures, repeatContext}) {
  for (const name of ['fresh', 'duplicate']) {
    const group = xfb?.[name];
    const summary = repeatContext?.[name];
    check(group && summary?.scanout && pictures?.[name] && repeatContext.spacing);
    const {fields, matched, otherOnly, noCopy} = group;
    check([fields, matched, otherOnly, noCopy].every(count) && fields === summary.fields &&
      fields === pictures[name].fields && matched + otherOnly + noCopy === fields &&
      noCopy === summary.scanout.noCopy && group.next?.bySwap <= otherOnly + summary.scanout.multipleCopies);
    for (const [data, keys] of [[group.after, after], [group.next, next]]) {
      check(data && keys.every(key => count(data[key])) &&
        keys.reduce((sum, key) => sum + data[key], 0) === fields);
    }
    check(group.next.tail === Number((name === 'duplicate') === repeatContext.spacing.lastDuplicate) &&
      group.after.missing >= group.next.tail);
  }
  return xfb;
}
