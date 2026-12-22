// SPDX-License-Identifier: GPL-2.0-or-later
// Guards need the original address sequences. Repeat needs the original
// dispatch head. Table formation can replace that head last.
import {RegionLowering, RegionWorker, passTotals, recordPass, researchCounters, timingPasses} from './lower.js';

export const stages = Object.freeze(['guards', 'registers', 'branches', 'repeat', 'tables']);
export const candidates = Object.freeze([...timingPasses, 'pipeline', 'batch', ...Object.keys(researchCounters)]);
export const isPipeline = pass => pass === 'pipeline' || pass === 'batch';

// Only the last successful probe is in final coordinates. Installing
// counters between stages would change recognition and later offsets.
class Pipeline {
  #strategy;
  #onEdit;
  #active = false;
  #failed = false;
  #totals = {fragments:0, changed:0, refused:0, inputBytes:0, outputBytes:0};

  constructor(strategy, onEdit = fragment => fragment) {
    this.#strategy = strategy;
    if (typeof onEdit !== 'function') throw Error('Invalid pipeline callback');
    this.#onEdit = onEdit;
  }

  lower(source) {
    if (this.#active || this.#failed) throw Error('Region pipeline unavailable');
    this.#active = true;
    try {
      const {fragment, offset, pass} = this.#strategy.transform(source);
      const totals = this.#totals;
      ++totals.fragments;
      totals.inputBytes += source.code.length;
      totals.outputBytes += fragment.code.length;
      if (!pass) {
        ++totals.refused;
        return source;
      }
      ++totals.changed;
      return this.#onEdit(fragment, offset, pass);
    } catch (error) {
      // A failed fragment invalidates the entire measurement.
      this.#failed = true;
      throw error;
    } finally {
      this.#active = false;
    }
  }

  report() {
    if (this.#active || this.#failed) throw Error('Region pipeline unavailable');
    return {...this.#totals, stages:stages.map((pass, i) => ({pass, ...this.#strategy.stageReport(i)}))};
  }
}

// The reference runs independent workers and remaps every relocation
// between stages. Keep it available for differential checks.
class Independent {
  #workers;
  #last;

  constructor(module) {
    this.#workers = stages.map(pass => new RegionLowering(module, (fragment, offset) => {
      this.#last = {offset, pass};
      return fragment;
    }, pass));
  }

  transform(fragment) {
    this.#last = undefined;
    for (const worker of this.#workers) fragment = worker.lower(fragment);
    return {fragment, ...this.#last};
  }

  stageReport(i) {
    return this.#workers[i].report();
  }
}

// A single worker sorts and reads once. Successful stages still publish
// separately so the host can validate each intermediate transformation.
class Batched {
  #worker;
  #reports = stages.map(passTotals);

  constructor(module) {
    this.#worker = new RegionWorker(module, 'batch', stages);
  }

  transform(source) {
    const {fragment, pass, stats, history} = this.#worker.run(source);
    let bytes = source.code.length;
    for (const [i, stage] of stages.entries()) {
      recordPass(this.#reports[i], stage, bytes, history[i]);
      bytes = history[i]?.length ?? bytes;
    }
    return {fragment, offset:stats?.probeOffset, pass};
  }

  stageReport(i) {
    return this.#reports[i];
  }
}

export class RegionPipeline extends Pipeline {
  constructor(module, onEdit) {
    super(new Independent(module), onEdit);
  }
}

export class BatchPipeline extends Pipeline {
  constructor(module, onEdit) {
    super(new Batched(module), onEdit);
  }
}


// Only the diagnostic launch runs this reference. Compare each result
// before inserting its probe. These launches never contribute timings.
export class CheckedBatch {
  #reference;
  #worker;
  #probe;
  #matched = 0;
  #failed = false;
  #onEdit;

  constructor(module, onEdit) {
    if (typeof onEdit !== 'function') throw Error('Missing verification probe');
    const save = (fragment, offset, pass) => {
      this.#probe = {offset, pass};
      return fragment;
    };
    this.#reference = new RegionPipeline(module, save);
    this.#worker = new BatchPipeline(module, save);
    this.#onEdit = onEdit;
  }

  lower(source) {
    if (this.#failed) throw Error('Batch verification unavailable');
    try {
      this.#probe = undefined;
      const expected = this.#reference.lower(source);
      const probe = this.#probe;
      this.#probe = undefined;
      const actual = this.#worker.lower(source);
      if (probe?.offset !== this.#probe?.offset || probe?.pass !== this.#probe?.pass ||
          (actual === source) !== (expected === source) ||
          (actual !== source && !sameBody(actual, expected)))
        throw Error('Batch differs from reference pipeline');
      ++this.#matched;
      return probe ? this.#onEdit(actual, probe.offset, probe.pass) : source;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  report() {
    if (this.#failed) throw Error('Batch verification unavailable');
    const stats = this.#worker.report();
    if (stats.fragments !== this.#matched || JSON.stringify(stats) !== JSON.stringify(this.#reference.report()))
      throw Error('Batch totals differ from reference pipeline');
    return {...stats, matched:this.#matched};
  }
}

export function sameBody(a, b) {
  // Both workers copy the same entry and heap metadata by reference.
  if (a.entries !== b.entries || a.heapBases !== b.heapBases ||
      a.code.length !== b.code.length || a.relocs.length !== b.relocs.length) return false;
  for (let i = 0; i < a.code.length; ++i) if (a.code[i] !== b.code[i]) return false;
  for (let i = 0; i < a.relocs.length; ++i) {
    const left = a.relocs[i], right = b.relocs[i];
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length ||
        keys.some(key => !Object.hasOwn(right, key) || left[key] !== right[key])) return false;
  }
  return true;
}

// Count only actual taken conditional backedges, just like the single
// pass probe. Keep each stage separate so no pass can mask a missing hit.
export function stageCounts(readings) {
  if (!Array.isArray(readings) || readings.length !== stages.length ||
      !stages.every((_, i) => Number.isSafeInteger(readings[i]) && readings[i] >= 0))
    throw Error('Invalid pipeline counters');
  return Object.fromEntries(stages.map((pass, i) => [pass, readings[i]]));
}

export function stageDifference(before, after) {
  return stageCounts(stages.map(pass => {
    const a = before?.[pass], b = after?.[pass];
    if (!Number.isSafeInteger(a) || a < 0 || !Number.isSafeInteger(b) || b < a)
      throw Error('Invalid pipeline snapshot');
    return b - a;
  }));
}
