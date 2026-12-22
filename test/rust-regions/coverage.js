// SPDX-License-Identifier: GPL-2.0-or-later
// Match the original assembler's name section after claimEntries. The
// sampler consumes these names in memory and publishes only aggregate bins.
import {RegionLowering} from './lower.js';

// Bit positions are part of the sampler contract, independent of UI order.
const passes = ['registers', 'branches', 'guards', 'forward', 'tables'];
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const hex = pc => pc.toString(16).padStart(8, '0');

function regionId(fragments) {
  if (!Array.isArray(fragments) || !fragments.length) throw Error('Missing coverage fragments');
  let lowest = Infinity;
  const owners = new Set();
  const layout = fragments[0]?.layout ?? 0;
  let heap;
  for (const f of fragments) {
    if (!u32(f?.entry) || !Array.isArray(f.entries) || !f.entries.includes(f.entry) ||
        !(f.code instanceof Uint8Array) || !f.code.length || !Array.isArray(f.relocs) ||
        !u32(layout) || (f.layout ?? 0) !== layout)
      throw Error('Invalid coverage fragment');
    if (f.heapBases !== undefined) {
      const bases = f.heapBases;
      if (!Array.isArray(bases) || bases.length !== 2 || !u32(bases[0]) || !u32(bases[1]) ||
          (heap && (heap[0] !== bases[0] || heap[1] !== bases[1])))
        throw Error('Invalid coverage heap');
      heap = bases;
    }
    for (const pc of f.entries) {
      if (!u32(pc) || pc % 4 || owners.has(pc)) throw Error('Invalid coverage ownership');
      owners.add(pc);
      lowest = Math.min(lowest, pc);
    }
  }
  return 'r' + hex(lowest);
}

export function fragmentNames(fragments) {
  const id = regionId(fragments);
  return fragments.map(f => id + '_f' + hex(f.entry));
}

// The chained assembler imports every distinct helper and region_chain,
// then emits three local functions before the fragments. Relocation
// patching preserves body lengths. Leave every original object intact.
export function tierGroup(fragments) {
  const id = regionId(fragments);
  const imports = new Set();
  const bodies = fragments.map(f => {
    for (const r of f.relocs) if (r.kind === 'import') imports.add(r.name);
    for (const r of f.cold?.relocs ?? []) if (r.kind === 'import') imports.add(r.name);
    return [id + '_f' + hex(f.entry), f.code.length];
  });
  return {first:imports.size + 4, bodies};
}

function classify({code, relocs}, workers) {
  const bucket = code.length < 1024 ? 0 : code.length < 4096 ? 1 : code.length < 16384 ? 2 : 3;
  let flags = bucket << 5;
  for (const [bit, worker] of workers.entries()) {
    // All five jobs start from the original body. Only relocation offsets
    // affect lowering. Discard the job and its result before assembly.
    const input = {code:new Uint8Array(code), relocs:relocs.map(({offset}) => ({offset}))};
    if (worker.lower(input) !== input) flags |= 1 << bit;
  }
  return flags;
}

export function createCoverage(workerModule) {
  const workers = passes.map(pass => new RegionLowering(workerModule, undefined, pass));
  const bodies = new Map();
  let failed = false;
  return {
    inspect(fragments) {
      if (failed) throw Error('Region coverage unavailable');
      try {
        const names = fragmentNames(fragments);
        for (const [index, fragment] of fragments.entries()) {
          const name = names[index];
          if (bodies.has(name)) throw Error('Duplicate coverage body');
          bodies.set(name, classify(fragment, workers));
        }
        return fragments;
      } catch {
        // The optimizer can catch an assembly error and continue. Never
        // let the sampler accept a partial or ambiguous set of names.
        failed = true;
        bodies.clear();
        throw Error('Invalid region coverage input');
      }
    },
    snapshot() {
      if (!bodies.size || failed) throw Error('Region coverage unavailable');
      return Array.from(bodies);
    }
  };
}
