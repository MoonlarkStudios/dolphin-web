// SPDX-License-Identifier: GPL-2.0-or-later
// Join a separate block census to the original sampled owners. The census
// window can include warmup. A visit establishes reachability in that run,
// never a fraction of an owner's sampled CPU time.
const count = n => Number.isSafeInteger(n) && n >= 0;
const counters = () => ({owners:0, activations:0, misses:0, visits:0});
const weight = () => ({owners:0, percent:0});
const family = () => ({
  eligible:weight(), none:weight(), mixed:weight(), only:weight(), unmarked:weight(),
  matchingVisits:0, otherVisits:0
});

function plus(total, n) {
  if (!count(n) || !count(total + n)) throw Error('Invalid multi-entry count');
  return total + n;
}

function identify(name, entry) {
  if (typeof name !== 'string' || !/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) ||
      parseInt(name.slice(-8), 16) !== entry || entry % 4)
    throw Error('Invalid multi-entry identity');
}

function sameSource(a, b) {
  return a.entries.length === b.entries.length && a.entries.every((v, i) => v === b.entries[i]) &&
    a.ops?.length === b.ops.length &&
    a.ops.every(([pc, w], i) => pc === b.ops[i][0] && w === b.ops[i][1]);
}

function addCounts(out, probe) {
  ++out.owners;
  out.activations = plus(out.activations, probe.activations);
  out.misses = plus(out.misses, probe.misses);
  for (const n of probe.hits) out.visits = plus(out.visits, n);
}

function addWeight(out, percent) {
  ++out.owners;
  out.percent += percent;
}

// Every percentage uses total sampled emulation-thread CPU, including
// helper and unidentified time. Within each family eligible is partitioned
// into none, mixed, only and unmarked. Families themselves can overlap.
// Family visit counts exclude probes with no matching control sample.
export function summarizeActive(bodies, totalMs, probes, recoverBlocks, screens) {
  if (!Array.isArray(bodies) || !Number.isFinite(totalMs) || totalMs <= 0 ||
      probes?.version !== 1 || !Array.isArray(probes.bodies))
    throw Error('Invalid multi-entry study');
  const sampled = new Map(), marked = new Map();
  const all = counters(), unsampled = counters(), unmarked = weight();
  const families = Object.fromEntries(Object.keys(screens).map(k => [k, family()]));
  let sampledMs = 0;
  for (const body of bodies) {
    identify(body.name, body.entry);
    if (sampled.has(body.name) || !Array.isArray(body.entries) || !body.entries.includes(body.entry) ||
        !Number.isFinite(body.ms) || body.ms < 0) throw Error('Invalid multi-entry control');
    sampled.set(body.name, body);
    sampledMs += body.ms;
  }
  if (sampledMs > totalMs + 0.001) throw Error('Inconsistent multi-entry CPU weights');
  for (const probe of probes.bodies) {
    const {name, entries, ops, hits} = probe;
    const entry = entries?.[0];
    identify(name, entry);
    if (marked.has(name) || !Array.isArray(hits) || hits.length !== entries.length ||
        !recoverBlocks({entry, entries, ops})) throw Error('Invalid multi-entry probe');
    marked.set(name, hits);
    const body = sampled.get(name);
    if (body && (!recoverBlocks(body) || !sameSource(body, probe)))
      throw Error('Changed multi-entry source');
    addCounts(all, probe);
    if (!body) addCounts(unsampled, probe);
  }

  // Include each eligible owner once per screen, even with multiple
  // overlapping blocks. A missing probe is distinct from a zero counter.
  for (const body of bodies) {
    const result = recoverBlocks(body);
    if (!result) continue;
    const hits = marked.get(body.name);
    const percent = 100 * (body.ms / totalMs);
    let eligible = false;
    for (const [name, matches] of Object.entries(screens)) {
      const mask = result.blocks.map(block => matches(block));
      if (!mask.some(Boolean)) continue;
      eligible = true;
      const bins = families[name];
      addWeight(bins.eligible, percent);
      if (!hits) {
        addWeight(bins.unmarked, percent);
        continue;
      }
      let matching = 0, other = 0;
      for (const [i, n] of hits.entries()) {
        if (mask[i]) matching += n;
        else other += n;
      }
      // Both sums are subsets of the checked global visit total.
      bins.matchingVisits += matching;
      bins.otherVisits += other;
      addWeight(!matching ? bins.none : other ? bins.mixed : bins.only, percent);
    }
    if (eligible && !hits) addWeight(unmarked, percent);
  }
  return {all, unsampled, unmarked, families};
}
