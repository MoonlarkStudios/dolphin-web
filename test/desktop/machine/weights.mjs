// SPDX-License-Identifier: GPL-2.0-or-later
// Keep diagnostic estimates in emulation-thread milliseconds per guest second.
// No extrapolation from block or operation counts.
const count = n => Number.isSafeInteger(n) && n >= 0;
const word = n => count(n) && n <= 0xffffffff;
const pc = n => word(n) && n % 4 === 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const close = (x, y) => Math.abs(x - y) < 0.001;
const sum = list => list.reduce((a,b) => a+b, 0);

function operations(ops) {
  return Array.isArray(ops) && ops.length > 0 &&
    ops.every(op => Array.isArray(op) && op.length === 2 && pc(op[0]) && word(op[1]));
}

function checkRange({bytes, samples, hits}) {
  if (typeof bytes !== 'string' || bytes.length % 2 || /[^0-9a-f]/.test(bytes) ||
      !count(samples) || !Array.isArray(hits)) throw Error('Invalid emitted code range');
  let previous = -1, total = 0;
  for (const pair of hits) {
    const [offset, n] = pair;
    if (!Array.isArray(pair) || pair.length !== 2 || !count(offset) || offset <= previous ||
        offset >= bytes.length / 2 || !count(n) || !n) throw Error('Invalid native offset sample');
    previous = offset;
    total += n;
  }
  if (total !== samples) throw Error('Native histogram disagrees with block');
}

export function nativeWeights(profile, cpuMs) {
  const {version, periodNs, samples, near, far, unmatched, overruns, dropped, liveBlocks, blocks} = profile;
  if (version !== 1 || periodNs !== 1000000 || ![samples, near, far, unmatched, overruns, liveBlocks].every(count) ||
      !samples || samples > 65536 || dropped !== 0 || !near || !Array.isArray(blocks) ||
      blocks.length > liveBlocks || samples !== near + far + unmatched)
    throw Error('Invalid native sampling totals');
  const ticks = samples + overruns;
  // The timer starts immediately after the first clock read. Fractional
  // intervals and a pending final tick may fall outside the two timestamps.
  if (!nonnegative(cpuMs) || Math.abs(cpuMs - ticks * periodNs / 1e6) > 3)
    throw Error('Native CPU timer does not cover the measured window');
  let main = 0, cold = 0;
  for (const b of blocks) {
    if (!pc(b.pc) || !pc(b.physical) || !word(b.flags) || !operations(b.ops) ||
        !count(b.published) || b.published >= samples) throw Error('Invalid native block');
    checkRange(b.near);
    checkRange(b.far);
    if (!b.near.samples && !b.far.samples || b.near.samples + b.far.samples > samples - b.published)
      throw Error('Invalid native block lifetime');
    main += b.near.samples;
    cold += b.far.samples;
  }
  if (near !== main || far !== cold) throw Error('Inconsistent native samples');
  return {ticks, samples, near, far, unmatched, overruns};
}

export function browserWeights(profile, thread) {
  const {version, bodies, unmappedFragments, unmappedMs} = profile;
  const {fragments, estimatedMs} = thread.all.cpuProfile;
  if (version !== 1 || !Array.isArray(bodies) || !bodies.length || !count(unmappedFragments) ||
      !nonnegative(unmappedMs) || (!unmappedFragments && unmappedMs !== 0) ||
      bodies.length + unmappedFragments !== fragments.functions) throw Error('Invalid browser totals');
  const ids = new Set(), names = new Set();
  let prior = Infinity, total = unmappedMs;
  const periods = thread.periods.map(() => 0);
  for (const b of bodies) {
    if (!count(b.id) || ids.has(b.id) || !/^r[\da-f]{8}_f[\da-f]{8}$/.test(b.name) ||
        names.has(b.name) || !pc(b.entry) || parseInt(b.name.slice(-8), 16) !== b.entry ||
        !Array.isArray(b.entries) || !b.entries.includes(b.entry) || !b.entries.every(pc) ||
        !count(b.index) || !count(b.wasmBytes) || !b.wasmBytes || b.ops !== null && !operations(b.ops))
      throw Error('Invalid sampled browser identity');
    ids.add(b.id);
    names.add(b.name);
    if (!nonnegative(b.ms) || b.ms > prior || !Array.isArray(b.periodMs) ||
        b.periodMs.length !== periods.length || !b.periodMs.every(nonnegative) || !close(sum(b.periodMs), b.ms))
      throw Error('Invalid browser CPU weights');
    b.periodMs.forEach((ms, i) => { periods[i] += ms; });
    prior = b.ms;
    total += b.ms;
  }
  if (!close(total, estimatedMs.fragment) ||
      periods.some((ms, i) => ms > thread.periods[i].all.cpuProfile.estimatedMs.fragment + 0.001))
    throw Error('Inconsistent browser CPU weights');
}

// Matching by PC alone would conflate different translations. A native
// block can inline several browser functions and overlap a function more
// than once. Count each such block once per selection, never once per word.
const key = ([pc, word]) => pc + '/' + word;
function inverted(blocks) {
  const index = new Map();
  for (const block of blocks) {
    for (const op of block.ops) {
      const k = key(op);
      if (!index.has(k)) index.set(k, new Set());
      index.get(k).add(block);
    }
  }
  return index;
}

export function orderedMatch(body, block) {
  return body.ops !== null && body.entries.length === 1 && body.entry === block.pc &&
    body.ops.length === block.ops.length && body.ops.every(([pc, word], i) =>
      pc === body.entry + i * 4 && pc === block.ops[i][0] && word === block.ops[i][1]);
}

export function compareBodies(bodies, blocks, browserSeconds, nativeMsPerTick) {
  const index = inverted(blocks);
  if (!Number.isFinite(browserSeconds) || browserSeconds <= 0 ||
      !Number.isFinite(nativeMsPerTick) || nativeMsPerTick <= 0) throw Error('Invalid guest clocks');
  return bodies.map((body, i) => {
    const touching = new Set();
    for (const op of body.ops ?? []) for (const block of index.get(key(op)) ?? []) touching.add(block);
    const exact = [...touching].filter(block => orderedMatch(body, block));
    const browser = body.ms / browserSeconds;
    const overlap = nativeCost(touching, nativeMsPerTick);
    return {rank:i+1, body, browser, touching, overlap, exact, difference:browser - overlap};
  });
}

export function nativeCost(blocks, msPerTick) {
  let hits = 0;
  for (const block of blocks) hits += block.near.samples + block.far.samples;
  return hits * msPerTick;
}

// Report both a broad static screen and a narrower structural family.
// The latter describes opcode counts and GQR operands only. It is never
// a compiler admission check or proof of identical programs across games.
export function pairedMemory(ops) {
  return ops?.some(([,w]) => [56,57,60,61].includes(w >>> 26)) ?? false;
}

// A broad screen for a fragment with multiple installed entries and at
// least one displacement-based integer, scalar FP or paired access.
// An arbitrary entry can skip the memory instruction altogether.
export function multiEntryMemory({entries, ops}) {
  return entries.length > 1 && Boolean(ops?.some(([,w]) => {
    const op = w >>> 26;
    return (op >= 32 && op <= 57) || op === 60 || op === 61;
  }));
}

export function pairedKernel(ops) {
  if (ops?.length !== 51) return false;
  const expected = new Map([[56,13],[60,6],[4,21],[50,3],[54,3],[14,2],[37,1],[15,1],[19,1]]);
  const arithmetic = new Map([[15,9],[12,6],[14,6]]);
  for (const [,w] of ops) {
    const op = w >>> 26;
    if (!expected.get(op) || ((op === 56 || op === 60) && (w & 0xf000))) return false;
    expected.set(op, expected.get(op)-1);
    if (op === 4) {
      const xo = w >>> 1 & 31;
      if (!arithmetic.get(xo)) return false;
      arithmetic.set(xo, arithmetic.get(xo)-1);
    }
  }
  return true;
}
