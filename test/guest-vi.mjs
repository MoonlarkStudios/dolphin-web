// SPDX-License-Identifier: GPL-2.0-or-later
// Event order mirrors guest_vi::Event. A PI cause rising edge need not
// mean the CPU has entered the handler. A write is one 16-bit left XFB
// MMIO write, including a rewrite of the existing value.
const scan = 0, interrupt = 1;
// Delivery counts the CPU callback latching a pending request. Masked is
// its subset with PE interrupts disabled. Polling tokens are a lower bound
// because the callback can coalesce a same-value token with a finish.
// tokenRead and tokenPoll count read runs with and without a latched
// interrupt. tokenReread counts runs with at least two reads. postCopyRead
// means a tagged batch was still latched. Its value can be overwritten.
const signals = ['finish', 'ack', 'write', 'token', 'tokenAck',
  'tokenDelivery', 'finishDelivery', 'tokenMasked', 'finishMasked', 'pollingToken',
  'tokenRead', 'tokenPoll', 'tokenReread', 'postCopyDelivery', 'postCopyRead', 'postCopyAck'];
// These are alternatives to the ordinary VI edge, not extra interrupts.
// Count the last edge per field. A queued batch can overlap a prior latch.
const states = ['neitherAtVi', 'queuedAtVi', 'latchedAtVi', 'bothAtVi'];
const firstExtraEdge = signals.length + 2;
const parent = {tokenMasked:'tokenDelivery', finishMasked:'finishDelivery',
  postCopyDelivery:'tokenDelivery', postCopyRead:'tokenRead', postCopyAck:'tokenAck'};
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
  check(viKinds === firstExtraEdge + states.length - 1);
  check(Array.isArray(vi) && vi.length % 3 === 0 && vi.every(word));
  const rows = [];
  let events = [];
  // The first measured scanout can inherit a latch from warmup.
  let latched;
  for (let i = 0; i < vi.length; i += 3) {
    const id = vi[i], kind = vi[i + 1], ticks = vi[i + 2];
    check(id === boundaries[(rows.length + 1) * 5] && kind < viKinds &&
      (!events.length || ticks >= events.at(-1).ticks));
    if (kind === interrupt || kind >= firstExtraEdge) {
      const state = states[kind === interrupt ? 0 : 1 + kind - firstExtraEdge];
      const held = state === 'latchedAtVi' || state === 'bothAtVi';
      check(latched === undefined || latched === held);
      latched = held;
      events.push({kind:interrupt, state, ticks, order:i});
      continue;
    }
    if (kind !== scan) {
      const name = signals[kind - 2];
      const previous = events.at(-1);
      if (parent[name]) {
        const source = name === 'postCopyDelivery' && previous?.name === 'tokenMasked' ?
          events.at(-2) : previous;
        check(source?.ticks === ticks && source.name === parent[name]);
      }
      if (name === 'postCopyDelivery') latched = true;
      if (name === 'tokenAck' || name === 'tokenRead') {
        const tagged = signals[vi[i + 4] - 2] === (name === 'tokenAck' ? 'postCopyAck' : 'postCopyRead');
        check(latched === undefined || latched === tagged);
        latched = name === 'tokenAck' ? false : tagged;
      }
      if (name === 'tokenPoll') {
        check(!latched);
        latched = false;
      }
      if (name === 'tokenReread')
        check(['tokenRead', 'postCopyRead', 'tokenPoll'].includes(previous?.name));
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
    ...Object.fromEntries(states.map(name => [name, 0])),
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
    ++group[edge.state];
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
      sameWithoutWrite <= group.write?.absent && states.every(k => count(group[k])) &&
      states.reduce((sum, k) => sum + group[k], 0) === fields - noVi);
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
    check(group.tokenReread.events <= group.tokenRead.events + group.tokenPoll.events);
    for (const [child, source] of Object.entries(parent)) {
      const all = group[source], subset = group[child];
      check(subset.events <= all.events && subset.absent >= all.absent &&
        subset.withoutVi <= all.withoutVi && subset.both <= all.both &&
        subset.before + subset.both <= all.before + all.both &&
        subset.after + subset.both <= all.after + all.both);
    }
  }
  return vi;
}
