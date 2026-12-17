// SPDX-License-Identifier: GPL-2.0-or-later
// Event order mirrors guest_vi::Event. A PI cause rising edge need not
// mean the CPU has entered the handler. A write is one 16-bit left XFB
// MMIO write, including a rewrite of the existing value.
const scan = 0, interrupt = 1;
const signals = ['finish', 'ack', 'write'];
const count = n => Number.isSafeInteger(n) && n >= 0;
const word = n => (n >>> 0) === n;
const partitions = ['absent', 'withoutVi', 'before', 'both', 'after'];
const groups = ['fresh', 'duplicate', 'beforeDuplicate', 'afterDuplicate'];

function check(valid) {
  if (!valid) throw Error('Inconsistent guest VI event diagnostic');
}

// Each interval starts immediately after the prior CPU scanout and ends
// at this output. Check IDs against the independently aligned swap ring.
// Ticks are relative to the prior output, not the VI end callback.
function read({vi, boundaries}, intervals) {
  check(Array.isArray(vi) && vi.length % 3 === 0 && vi.every(word));
  const rows = [];
  let events = [];
  for (let i = 0; i < vi.length; i += 3) {
    const id = vi[i], kind = vi[i + 1], ticks = vi[i + 2];
    check(id === boundaries[(rows.length + 1) * 5] && kind <= 4 &&
      (!events.length || ticks >= events.at(-1).ticks));
    if (kind !== scan) {
      events.push({kind, ticks, order:i});
      continue;
    }
    const picture = intervals[rows.length]?.picture;
    check(ticks > 0 && ['fresh', 'duplicate'].includes(picture?.kind) &&
      typeof picture.sameTarget === 'boolean');
    rows.push({picture, ticks, events});
    events = [];
  }
  check(!events.length && rows.length === intervals.length);
  return rows;
}

function empty() {
  return {fields:0, ticks:0, noVi:0, multipleVi:0, viLeadTicks:0, sameWithoutWrite:0,
    ...Object.fromEntries(signals.map(name => [name, {
      events:0, absent:0, withoutVi:0, before:0, both:0, after:0,
      firstTicks:0, beforeTicks:0, afterTicks:0
    }]))};
}

// Classify events relative to the last VI interrupt preceding this
// output. Preserve both sides when an interval has multiple finishes.
// Ticks are sums, using the nearest event on each side of the edge.
function add(group, {picture, events, ticks}) {
  ++group.fields;
  group.ticks += ticks;
  const edges = events.filter(e => e.kind === interrupt);
  const edge = edges.at(-1);
  if (!edge) ++group.noVi;
  else {
    group.viLeadTicks += ticks - edge.ticks;
    if (edges.length > 1) ++group.multipleVi;
  }
  for (const [i, name] of signals.entries()) {
    const stats = group[name];
    const matches = events.filter(e => e.kind === i + 2);
    if (!matches.length) {
      ++stats.absent;
      if (name === 'write' && picture.sameTarget) ++group.sameWithoutWrite;
      continue;
    }
    stats.events += matches.length;
    stats.firstTicks += matches[0].ticks;
    if (!edge) {
      ++stats.withoutVi;
      continue;
    }
    // Array order breaks ties when a callback and an MMIO write share a tick.
    const before = matches.findLast(e => e.order < edge.order);
    const after = matches.find(e => e.order > edge.order);
    if (before) stats.beforeTicks += edge.ticks - before.ticks;
    if (after) stats.afterTicks += after.ticks - edge.ticks;
    ++stats[before && after ? 'both' : before ? 'before' : 'after'];
  }
}

export function summarizeVi(recording, intervals, thread) {
  const vi = Object.fromEntries(groups.map(name => [name, empty()]));
  const rows = read(recording, intervals);
  for (const [i, row] of rows.entries()) {
    add(vi[row.picture.kind], row);
    if (row.picture.kind !== 'duplicate') continue;
    if (i) add(vi.beforeDuplicate, rows[i - 1]);
    if (i + 1 < rows.length) add(vi.afterDuplicate, rows[i + 1]);
  }
  return validateVi({...thread, vi});
}

export function validateVi({vi, pictures, repeatContext}) {
  for (const name of groups) {
    const group = vi?.[name];
    check(group && group.fields === pictures?.[name]?.fields);
    const {fields, ticks, noVi, multipleVi, viLeadTicks, sameWithoutWrite} = group;
    check([fields, ticks, noVi, multipleVi, viLeadTicks, sameWithoutWrite].every(count) &&
      (fields ? ticks >= fields : ticks === 0) && noVi + multipleVi <= fields &&
      viLeadTicks <= ticks && (noVi < fields || !viLeadTicks) &&
      sameWithoutWrite <= group.write?.absent);
    const same = repeatContext?.[name]?.scanout?.sameTarget;
    if (same !== undefined) check(sameWithoutWrite <= same &&
      group.write.absent - sameWithoutWrite <= fields - same);
    for (const signal of signals) {
      const s = group[signal];
      check(s && partitions.every(k => count(s[k])) &&
        partitions.reduce((n, k) => n + s[k], 0) === fields &&
        s.withoutVi <= noVi && s.withoutVi + s.absent >= noVi &&
        [s.events, s.firstTicks, s.beforeTicks, s.afterTicks].every(count) &&
        s.events >= fields - s.absent + s.both && s.firstTicks <= ticks &&
        (s.absent < fields || !(s.events || s.firstTicks)) &&
        s.beforeTicks <= ticks - viLeadTicks && s.afterTicks <= viLeadTicks &&
        (s.before || s.both || !s.beforeTicks) && (s.after || s.both || !s.afterTicks));
    }
  }
  return vi;
}
