// SPDX-License-Identifier: GPL-2.0-or-later
// Increment one counter for an entire load/store run or one successful
// branch. The index carries the run length or pair of register counts.
// Weight the histogram only after reading it from the private test heap.
const tiers = ['plain', 'helper', 'opaque'];
export const carryCounters = Object.freeze(['activations', 'loads', 'stores',
  ...tiers.flatMap(tier => ['Edges','Loads','Stores'].map(key => tier + key))]);
const firstEdge = 65;
export const carryBins = firstEdge + tiers.length * 33 * 33;

function transfer(bin) {
  const pair = bin - firstEdge;
  const stores = Math.floor(pair / 33) % 33, loads = pair % 33;
  const tier = tiers[Math.floor(pair / (33 * 33))];
  if (!tier || !loads || stores > loads || (tier === 'opaque' && stores))
    throw Error('Invalid register transfer');
  return {tier, stores, loads};
}

export function carrySite(code, offset, bin) {
  if (!Number.isInteger(bin) || bin < 0 || bin >= carryBins) throw Error('Invalid register bin');
  if (bin === 0) return {name:'activations', edge:false};
  if (bin < firstEdge) {
    if (code[offset] !== 0x20 || code[offset + 1] !== 0)
      throw Error('Invalid register copy');
    return {name:bin <= 32 ? 'loads' : 'stores', edge:false};
  }
  const {tier, stores, loads} = transfer(bin);
  const op = code[offset];
  if (op !== 0x0d && op !== 0x0c) throw Error('Missing register branch');
  return {name:tier + 'Edges', edge:op === 0x0d, tier, stores, loads};
}

export function carrySnapshot(counts) {
  const out = Object.fromEntries(carryCounters.map(name => [name, 0]));
  if (counts.length !== carryBins) throw Error('Incomplete register histogram');
  for (let bin = 0; bin < counts.length; ++bin) {
    const hits = Number(Atomics.load(counts, bin));
    if (!hits) continue;
    if (bin === 0) out.activations = hits;
    else if (bin <= 32) out.loads += hits * bin;
    else if (bin <= 64) out.stores += hits * (bin - 32);
    else {
      const {tier, stores, loads} = transfer(bin);
      out[tier + 'Edges'] += hits;
      out[tier + 'Loads'] += hits * loads;
      out[tier + 'Stores'] += hits * stores;
    }
  }
  if (!Object.values(out).every(Number.isSafeInteger)) throw Error('Unsafe register count');
  return out;
}

// Static load/store sites count runs. For edges, count the subsets
// with at least one load or store separately. They can overlap.
export function checkCarry({sites, inserted, inspected, inspectedBytes}, counts) {
  let total = sites.activations + sites.loads + sites.stores;
  if (inspectedBytes < 4096 * inspected || !counts.loads || !counts.stores)
    throw Error('Incomplete register census');
  for (const tier of tiers) {
    total += sites[tier + 'Edges'];
    for (const row of [sites, counts]) {
      const n = row[tier + 'Edges'];
      const loads = row[tier + 'Loads'], stores = row[tier + 'Stores'];
      const max = row === sites ? n : 32 * n;
      if (loads < n || loads > max || stores > loads || (tier === 'opaque' && stores))
        throw Error('Inconsistent register census');
    }
  }
  if (total !== inserted) throw Error('Changed register census coverage');
}
