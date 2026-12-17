// SPDX-License-Identifier: GPL-2.0-or-later
// Event order mirrors guest_vi::Event. A PI cause rising edge need not
// mean the CPU has entered the handler. A write is one 16-bit left XFB
// MMIO write, including a rewrite of the existing value.
const scan = 0, interrupt = 1;
// Delivery counts the CPU callback latching a pending request. Masked is
// its subset with PE interrupts disabled. Polling tokens are a lower bound
// because the callback can coalesce a same-value token with a finish.
const signals = ['finish', 'ack', 'write', 'token', 'tokenAck',
  'tokenDelivery', 'finishDelivery', 'tokenMasked', 'finishMasked', 'pollingToken'];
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
function read({vi, viKinds, boundaries}, intervals) {
  // Older binaries cannot distinguish masked delivery from no delivery.
  check(viKinds === signals.length + 2);
  check(Array.isArray(vi) && vi.length % 3 === 0 && vi.every(word));
  const rows = [];
  let events = [];
  for (let i = 0; i < vi.length; i += 3) {
    const id = vi[i], kind = vi[i + 1], ticks = vi[i + 2];
    check(id === boundaries[(rows.length + 1) * 5] && kind < viKinds &&
      (!events.length || ticks >= events.at(-1).ticks));
    if (kind !== scan) {
      const name = signals[kind - 2];
      if (name === 'tokenMasked' || name === 'finishMasked') {
        const previous = events.at(-1);
        check(previous?.ticks === ticks && previous.name === name.replace('Masked', 'Delivery'));
      }
      events.push({kind, name, ticks, order:i});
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
  for (const name of signals) {
    const stats = group[name];
    const matches = events.filter(e => e.name === name);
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
    for (const source of ['token', 'finish']) {
      const delivery = group[source + 'Delivery'], masked = group[source + 'Masked'];
      check(masked.events <= delivery.events && masked.absent >= delivery.absent &&
        masked.withoutVi <= delivery.withoutVi && masked.both <= delivery.both &&
        masked.before + masked.both <= delivery.before + delivery.both &&
        masked.after + masked.both <= delivery.after + delivery.both);
    }
  }
  return vi;
}
