// SPDX-License-Identifier: GPL-2.0-or-later
import {callCounters, callSites, callTargets, checkCalls} from './call-sites.js';
import {carryBins, carryCounters, carrySite, carrySnapshot, checkCarry} from './carry-sites.js';
import {selectionCounters, selectionSites} from './selection.js';
import {pathCounters, pathSites} from './expression-paths.js';

// Only the live engine owns the counters. Never expose guest addresses.
const flowCounters = ['activations', 'heads', 'blocks', 'misses', 'mem1', 'swap32', 'swap16',
  'multiply', 'calls', 'lookups', 'fpRefused', 'xerRefused'];

const wordCounters = ['activations', 'other', 'first', 'loads', 'stores', 'copies', 'mixed'];
const loopCounters = ['activations', 'opaque', 'external', 'forward', 'self', 'pair', 'short', 'long', 'backward'];
const effectCounters = ['activations', 'other', 'static', 'call', 'jump', 'linked', 'returns', 'indirect',
  'isolated', 'first', 'same', 'different'];
const expressionCounters = ['activations', 'fp', 'opaque', 'otherStatic', 'jump', 'conditional',
  'longJump', 'longConditional'];
const compareCounters = [...expressionCounters, 'compareJump', 'compareConditional'];
export const censusPasses = Object.freeze(['census', 'flow', 'words', 'loops', 'effects', 'calls', 'carry',
  'expressions', 'compares', 'selection', 'sourceSelection']);

const selecting = pass => pass === 'selection' || pass === 'sourceSelection';

function counters(pass) {
  if (pass === 'sourceSelection') return [...selectionCounters, ...pathCounters];
  if (pass === 'selection') return selectionCounters;
  if (pass === 'compares') return compareCounters;
  if (pass === 'expressions') return expressionCounters;
  if (pass === 'carry') return carryCounters;
  if (pass === 'calls') return callCounters;
  if (pass === 'effects') return effectCounters;
  if (pass === 'loops') return loopCounters;
  if (pass === 'words') return wordCounters;
  if (pass === 'census' || pass === 'flow') return flowCounters;
  throw Error('Unknown execution census');
}

function enabled(pass, bin) {
  return pass !== 'flow' || bin <= 3 || bin >= 9;
}

export function difference(before, after, pass = 'census') {
  const names = counters(pass);
  const delta = {};
  for (const name of names) {
    if (!Number.isSafeInteger(before?.[name]) || before[name] < 0 ||
        !Number.isSafeInteger(after?.[name]) || after[name] < before[name])
      throw Error('Invalid execution counter');
    delta[name] = after[name] - before[name];
  }
  return delta;
}

// Independent of the timing worker. Insertions happen after planning.
export function createCensus(core, module, insert, pass = 'census') {
  const names = counters(pass);
  const bins = pass === 'carry' ? carryBins : names.length;
  const address = core._malloc(8 * bins) >>> 0;
  if (!address || address % 8) throw Error('Cannot allocate execution counters');
  const view = () => new BigUint64Array(core.HEAPU8.buffer, address, bins);
  view().fill(0n);
  // Mapped bodies can execute after collection. Keep the allocation for
  // the lifetime of the engine. Only the isolated oracle can release it.
  const totals = {mode:'hits', pass, fragments:0, inspected:0, inputBytes:0,
    inspectedBytes:0, inserted:0, sites:Object.fromEntries(names.map(name => [name, 0]))};
  if (pass === 'calls') totals.callRelocations = 0;
  let code, read, sites, calls, selection, paths, failed = false;
  const worker = new WebAssembly.Instance(module, {census:{
    read(ptr, length) {
      if (!code || read || length !== code.length || ptr <= 0)
        throw Error('Invalid census read');
      new Uint8Array(worker.memory.buffer, ptr, length).set(code);
      read = true;
    },
    sites(ptr, count) {
      if (!code || !read || sites || ptr <= 0 || ptr % 4 || count <= 0 || count > 32768)
        throw Error('Invalid census publication');
      const pairs = new Uint32Array(worker.memory.buffer, ptr, 2 * count);
      if (paths) {
        sites = pathSites(paths.fragment, paths.result, pairs).map(({offset, name}) => {
          ++totals.sites[name];
          return {offset, address:address + 8 * names.indexOf(name), edge:true};
        });
        return;
      }
      let last = 0;
      sites = [];
      for (let i = 0; i < pairs.length; i += 2) {
        const offset = pairs[i], raw = pairs[i + 1];
        if (offset <= last || offset >= code.length || raw >= bins || (i === 0) !== (raw === 0))
          throw Error('Invalid census site');
        last = offset;
        if (selecting(pass)) {
          const [at, bin] = selection.classify(offset, raw);
          ++totals.sites[names[bin]];
          sites.push({offset:at, address:address + 8 * bin, edge:false});
          continue;
        }
        if (pass === 'carry') {
          const {name, edge, tier, loads, stores} = carrySite(code, offset, raw);
          ++totals.sites[name];
          if (loads) ++totals.sites[tier + 'Loads'];
          if (stores) ++totals.sites[tier + 'Stores'];
          sites.push({offset, address:address + 8 * raw, edge});
          continue;
        }
        const bin = calls ? calls.classify(offset, raw) : raw;
        ++totals.sites[names[bin]];
        if (enabled(pass, bin))
          sites.push({offset, address:address + 8 * bin, edge:false,
            returning:pass === 'calls' && bin >= 1 && bin <= 3});
      }
      calls?.complete();
      selection?.complete();
    }
  }}).exports;

  const scan = worker[(pass === 'flow' ? 'census' : selecting(pass) ? 'compares' : pass) + '_v1'];
  function instrument(fragment, targets, selected) {
    if (failed || code || !(fragment.code instanceof Uint8Array)) throw Error('Invalid census fragment');
    try {
      if (pass === 'calls') {
        if (!targets) throw Error('Missing call ownership');
        calls = callSites(fragment, targets);
        totals.callRelocations += calls.total;
      }
      if (selecting(pass)) selection = selectionSites(selected.reason, selected.result?.edits);
      code = fragment.code;
      read = false;
      sites = undefined;
      const status = scan(code.length);
      if (status !== Number(Boolean(sites))) throw Error('Inconsistent census result');
      ++totals.fragments;
      totals.inputBytes += code.length;
      if (!sites) {
        selection?.complete();
        return fragment;
      }
      ++totals.inspected;
      totals.inspectedBytes += fragment.code.length;
      if (pass === 'sourceSelection' && selected.result?.edits.length > 1) {
        const entries = sites;
        paths = {fragment, result:selected.result};
        read = false;
        sites = undefined;
        if (worker.expression_edges_v1(code.length) !== Number(Boolean(sites)))
          throw Error('Inconsistent expression paths');
        sites = sites?.length ? entries.concat(sites).sort((a, b) => a.offset - b.offset) : entries;
      }
      totals.inserted += sites.length;
      const output = selected?.result?.fragment ?? fragment;
      return insert({...output, sites}, pass === 'carry' ? {counterBase:address} : undefined);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      code = calls = selection = paths = undefined;
    }
  }

  function available() {
    if (failed || code) throw Error('Incomplete census group');
  }
  return {
    instrument:fragment => instrument(fragment),
    instrumentSelection:(fragment, reason, result) => {
      if (!selecting(pass)) throw Error('Wrong selection diagnostic');
      return instrument(fragment, undefined, {reason, result});
    },
    instrumentGroup(fragments) {
      available();
      try {
        const targets = pass === 'calls' ? callTargets(fragments) : undefined;
        return fragments.map(f => instrument(f, targets));
      } catch (error) {
        // An optimizer can recover from a failed assembly. Such a
        // partial group cannot serve as evidence for this diagnostic.
        failed = true;
        throw error;
      }
    },
    snapshot() {
      available();
      const counts = view();
      if (pass === 'carry') return carrySnapshot(counts);
      return Object.fromEntries(names.map((name, i) => [name, Number(Atomics.load(counts, i))]));
    },
    report() {
      available();
      return {...totals, sites:{...totals.sites}};
    },
    release:() => core._free(address)
  };
}

// Do not convert these counts into CPU time. The two snapshots bracket
// the diagnostic including warmup and trace shutdown. Counters are read
// sequentially while the emulation thread can still be running.
export function checkCensus(row, pass, stats = row.preparation.prepared.rust) {
  const counts = row.rustCensus;
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const names = counters(pass);
  if (stats?.mode !== 'hits' || stats.pass !== pass ||
      ![stats.inspected, stats.fragments, stats.inputBytes, stats.inspectedBytes, stats.inserted].every(valid) ||
      !stats.inspected || stats.inspected > stats.fragments ||
      !stats.inspectedBytes || stats.inspectedBytes > stats.inputBytes ||
      !names.every(k => valid(stats.sites?.[k]) && valid(counts?.[k])) ||
      Object.keys(stats.sites).length !== names.length || Object.keys(counts).length !== names.length ||
      stats.sites.activations !== stats.inspected || counts.activations !== row.rustHits || !counts.activations)
    throw Error('Incomplete execution census');
  if (pass === 'expressions' || pass === 'compares' || selecting(pass)) {
    const paths = pass === 'sourceSelection' ? pathCounters.reduce((n, k) => n + stats.sites[k], 0) : 0;
    const blocks = stats.inserted - stats.inspected - paths;
    if (blocks < stats.inspected || blocks > 64 * stats.inspected ||
        !names.slice(1).some(k => counts[k]))
      throw Error('Incomplete expression counters');
    if (selecting(pass) && (!counts.emitted || stats.sites.emitted !== stats.blocks ||
        paths > 2 * (stats.blocks - stats.changed) ||
        !valid(stats.changed) || !stats.changed || stats.changed > stats.inspected || stats.changed > stats.blocks ||
        stats.blocks > 64 * stats.changed)) throw Error('Missing selected blocks');
  } else if (pass === 'carry') {
    checkCarry(stats, counts);
  } else if (pass === 'calls') {
    checkCalls(stats, counts);
  } else if (pass === 'effects') {
    const blockCounts = data => names.slice(1, 8).reduce((total, key) => total + data[key], 0);
    const blocks = blockCounts(stats.sites);
    if (blocks < stats.inspected || blocks > 64 * stats.inspected ||
        stats.sites.first > stats.sites.same + stats.sites.different ||
        Boolean(stats.sites.first) !== Boolean(stats.sites.same + stats.sites.different) ||
        !blockCounts(counts) || !(counts.isolated + counts.first))
      throw Error('Incomplete effect counters');
  } else if (pass === 'loops') {
    // One site per opaque block or per constant arm, up to two per
    // block. A scene may legitimately have no short cycles.
    const arms = stats.inserted - stats.inspected - stats.sites.opaque;
    if (stats.sites.opaque + Math.ceil(arms / 2) > 64 * stats.inspected ||
        stats.inserted < 2 * stats.inspected ||
        !names.slice(2).some(name => counts[name]))
      throw Error('Incomplete loop counters');
  } else if (pass === 'words') {
    if (!counts.first || !counts.other) throw Error('Missing word accesses');
  } else if (stats.sites.heads !== stats.inspected || stats.sites.misses !== stats.inspected ||
      stats.sites.blocks < stats.inspected || !counts.heads || !counts.blocks || !counts.lookups || !counts.misses)
    throw Error('Incomplete dispatch counters');
  let inserted = 0;
  for (const [bin, name] of names.entries()) {
    const active = enabled(pass, bin);
    if (active) inserted += stats.sites[name];
    if (counts[name] && !(active && stats.sites[name])) throw Error('Impossible counter');
  }
  if (pass !== 'carry' && inserted !== stats.inserted) throw Error('Changed counter coverage');
}
