// SPDX-License-Identifier: GPL-2.0-or-later
// Only the benchmark host sees PowerPC bytes. Rust receives copied words
// and returns one instruction-family index. It cannot publish any code.
import {fragmentNames} from './coverage.js';
import {createSourceSnapshot} from './source-snapshot.js';

export function classifier(module) {
  let words, read;
  const worker = new WebAssembly.Instance(module, {source:{
    read(ptr, count) {
      if (read || !words || words.length !== count || ptr <= 0 || ptr % 4)
        throw Error('Invalid PowerPC source read');
      new Uint32Array(worker.memory.buffer, ptr, count).set(words);
      read = true;
    }
  }}).exports;
  if (!(worker.memory.buffer instanceof ArrayBuffer)) throw Error('Shared source memory');
  return (entry, input) => {
    if (words || !(input instanceof Uint32Array) || !input.length || input.length > 4096 ||
        !Number.isInteger(entry) || entry < 0 || entry > 0xffff_ffff)
      throw Error('Invalid PowerPC source input');
    words = input;
    read = false;
    try {
      const result = worker.vocabulary_v1(entry, input.length);
      if (!read || !Number.isInteger(result) || result < 1 || result > 10)
        throw Error('Unclassified PowerPC source');
      return result;
    } finally {
      words = undefined;
    }
  };
}

export function sourceCoverage(core, api, module) {
  const snapshot = createSourceSnapshot(core, api, classifier(module));
  const names = new Map();
  const counts = Array(15).fill(0);
  let groups = 0, entries = 0, directGroups = 0, failed = false, sealed = false;
  function guard(fn) {
    if (failed) throw Error('Source coverage unavailable');
    try {
      return fn();
    } catch {
      // An optimizer may catch assembly errors and continue.
      failed = true;
      names.clear();
      throw Error('Incomplete PowerPC source coverage');
    }
  }
  return {
    remember(plan, result) {
      guard(() => {
        if (sealed) throw Error('Late source translation');
        snapshot.remember(plan, result);
      });
    },
    inspect(fragments) {
      return guard(() => {
        if (sealed) throw Error('Late source assembly');
        const keys = fragmentNames(fragments);
        const before = counts[1];
        for (const [i, f] of fragments.entries()) {
          const category = snapshot.category(f);
          if (names.has(keys[i]) || !Number.isInteger(category) || category < 0 || category >= counts.length)
            throw Error('Ambiguous source category');
          names.set(keys[i], category);
          ++counts[category];
          entries += f.entries.length;
        }
        ++groups;
        if (counts[1] > before) ++directGroups;
        return fragments;
      });
    },
    report() {
      return guard(() => {
        if (!groups) throw Error('No source groups');
        sealed = true;
        return {groups, entries, directGroups, counts:counts.slice(), identity:snapshot.identity()};
      });
    },
    snapshot() {
      return guard(() => {
        if (!sealed) throw Error('Unsealed source coverage');
        return Array.from(names);
      });
    }
  };
}
