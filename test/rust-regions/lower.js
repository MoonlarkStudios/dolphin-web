// SPDX-License-Identifier: GPL-2.0-or-later
import {DeferredSites, EdgeSites, WordSites, validEdgeSize, validEscapeGrowth, checkBiases, checkEscapes} from './relocations.js';
import {checkLaneStores, checkSwaps, supportsSwap, validSwapSize} from './swap.js';

// Only body bytes and sorted offsets enter the compiler's private memory.
// The browser retains entry ownership, relocation kinds and target metadata.
export const passCounters = Object.freeze({branches:'redirected', guards:'guards', tables:'tables',
  forward:'forwarded', repeat:'repeats', word:'words', edge:'edges', escape:'escapes', swap:'swaps'});
export const timingPasses = Object.freeze(['registers', ...Object.keys(passCounters)]);
// Keep the five-pass worker independent of experimental exports.
export const researchCounters = Object.freeze({deferred:'deferred', cycle:'cycles'});
const endianPass = pass => pass === 'endian_load' || pass === 'endian_other' || pass === 'endian_both';
const countKey = pass => researchCounters[pass] ?? passCounters[pass];

// One pair spans two or three bodies in a fragment of at most 64.
export function validCycleGrowth(bytes, changed, cycles) {
  if (![bytes, changed, cycles].every(Number.isSafeInteger) ||
      changed < 1 || cycles < changed || cycles > 32 * changed) return false;
  // Adjacent pairs add 28–36 bytes. Each intervening block requires
  // another 15 bytes and occupies one of the remaining body slots.
  const minSpaced = Math.max(0, Math.ceil((bytes - 36 * cycles) / 15));
  const maxSpaced = Math.min(cycles, 64 * changed - 2 * cycles, Math.floor((bytes - 28 * cycles) / 15));
  return minSpaced <= maxSpaced;
}

// Count three extra bytes per target, even if several prologue loads
// can be bypassed there. A fragment has at most 63 later blocks.
export function validForwardGrowth(bytes, changed, forwarded) {
  const targets = bytes / 3;
  return Number.isSafeInteger(targets) && targets >= changed && targets <= 63 * changed &&
    targets <= forwarded && forwarded <= 32 * targets;
}

// Each repeating block adds a loop, branch and end, plus optional
// predicates. It can skip up to one entry load per guest register.
export function validRepeatGrowth(bytes, changed, repeats, carried) {
  return [bytes, changed, repeats, carried].every(Number.isSafeInteger) &&
    changed > 0 && repeats >= changed && repeats <= 64 * changed &&
    bytes >= 5 * repeats && bytes <= 18 * repeats && carried >= 0 && carried <= 32 * repeats;
}

// The table pass replaces one group of six or more comparisons per body.
export function validTableSize(comparisons, changed) {
  return comparisons >= 6 * changed && comparisons <= 64 * changed;
}

// Loads shrink by seven bytes, stores by four.
export function validWordSize(saved, words) {
  return Number.isSafeInteger(words) && words > 0 && Number.isSafeInteger(saved) &&
    saved >= 4 * words && saved <= 7 * words && (saved - 4 * words) % 3 === 0;
}

// Identify the new local's complete entry and latch sequences. Probe only
// the taken conditional branches, never the original dispatcher returns.
function checkCycles(code, bytes, cycles, probe, order, relocs, offsets) {
  const tag = 63 + code[17];
  const adjacent = [0x41,1,0x21,tag,0x0b,3,0x40,2,0x40,0x20,tag,0x41,0,0x21,tag,0x45,0x0d,0];
  const spaced = [0x41,0x7f,0x21,tag,0x0b,0x20,tag,0x41,2,0x6a,0x21,tag,0x0b,
    3,0x40,2,0x40,2,0x40,2,0x40,0x20,tag,0x41,0,0x21,tag,0x0e,2,2,0,1,0x0b];
  const reset = [0x41,0,0x21,63];
  const prefix = [0x20,56,0x41];
  const fp = [0x20,64,0x45,0x71];
  const latch = [0x22,tag,0x0d,0,0x0b,0x0c];
  const matches = (at, pattern) => pattern.every((b, i) => b === bytes[at + i]);
  const branches = [];
  let shift = 0, site = 0, open = false;
  function insert(at, length) {
    while (site < order.length && relocs[order[site]].offset < at - shift) {
      if (offsets[site] !== relocs[order[site]].offset + shift) throw Error('Invalid cycle relocation');
      ++site;
    }
    shift += length;
  }
  for (let at = 19; at < bytes.length; ++at) {
    if (!open) {
      if (bytes[at] !== 0x41 || bytes[at - 1] !== 0x0b) continue;
      const length = matches(at, adjacent) ? adjacent.length : matches(at, spaced) ? spaced.length : 0;
      if (!length) continue;
      insert(at, length);
      at += length - 1;
      open = true;
    } else if (bytes[at] === 0x20 && matches(at, prefix) && matches(at - 4, reset)) {
      let end = at + 3;
      while (end < at + 7 && bytes[end] >= 128) ++end;
      if (bytes[end++] >= 128 || bytes[end++] !== 0x46) continue;
      if (matches(end, fp)) end += fp.length;
      if (!matches(end, latch) || code[at - shift] !== 0x0c ||
          code[at - shift + 1] !== bytes[end + 6] || bytes[end + 7] !== 0x0b) continue;
      branches.push(end + 2);
      insert(at, end + 5 - at);
      at = end + 4;
      open = false;
    }
  }
  insert(bytes.length, 0);
  if (open || ![65,66].includes(tag) || bytes[17] !== code[17] + 1 ||
      branches[0] !== probe || branches.length !== cycles || shift !== bytes.length - code.length ||
      site !== order.length) throw Error('Incomplete cycle edit');
  return branches;
}

function validate(code, relocs) {
  if (!(code instanceof Uint8Array) || code.length > 0xffffffff || !Array.isArray(relocs))
    throw Error('Invalid region fragment');
  for (const r of relocs) {
    if (!Number.isInteger(r?.offset) || r.offset < 0 || r.offset >= code.length)
      throw Error('Invalid region relocation');
  }
}

function read(job, codePtr, offsetPtr) {
  if (!job || job.order) throw Error('Unexpected region read');
  const {code, relocs, buffer} = job;
  const end = codePtr + code.length, limit = offsetPtr + 4 * relocs.length;
  if (!Number.isInteger(codePtr) || codePtr <= 0 || end > buffer.byteLength ||
      !Number.isInteger(offsetPtr) || offsetPtr <= 0 || offsetPtr % 4 || limit > buffer.byteLength ||
      (relocs.length && offsetPtr < end && codePtr < limit))
    throw Error('Invalid region buffers');
  // Sort only after Rust accepts the requested buffer sizes.
  const order = Array.from(relocs.keys()).sort((a, b) => relocs[a].offset - relocs[b].offset);
  const offsets = new Uint32Array(buffer, offsetPtr, order.length);
  new Uint8Array(buffer, codePtr, code.length).set(code);
  for (let i = 0; i < order.length; ++i) offsets[i] = relocs[order[i]].offset;
  Object.assign(job, {codePtr, offsetPtr, order});
}

function publish(job, codePtr, length, offsetPtr, removedLoads, foldedAdds, probeOffset,
  redirected = 0, guards = 0, tables = 0, forwarded = 0, repeats = 0, carried = 0, words = 0, edges = 0,
  escapes = 0, swaps = 0, deferred = 0, cycles = 0, lanes = 0, biases = 0) {
  if (!job?.order || (job.result && !job.stages)) throw Error('Unexpected region publication');
  const {code, order, buffer} = job;
  const endian = endianPass(job.pass);
  const changes = {registers:removedLoads + foldedAdds, branches:redirected, guards, tables,
    forward:forwarded, repeat:repeats, word:words, edge:edges, escape:escapes,
    [endian ? job.pass : 'swap']:swaps, deferred, cycle:cycles, lanes, bias:biases};
  if (job.stages) {
    // Repeat can expand beyond the largest standalone input. A later
    // table pass must then decline, even when there is buffer space.
    if (job.result?.code.length > 262144) throw Error('Oversized input to region stage');
    const index = job.stages.findIndex(pass => changes[pass] > 0);
    if (index < job.next) throw Error('Unexpected region stage');
    job.next = index + 1;
    job.pass = job.stages[index];
    job.mask |= 1 << index;
  }
  const forward = job.pass === 'forward';
  const repeat = job.pass === 'repeat';
  const escape = job.pass === 'escape';
  const saved = (job.result?.code.length ?? code.length) - length;
  // At minimum an eliminated load removes get/load/set, and an add
  // simplification removes get/drop. When inserting instructions the
  // published bytes must still fit beside the offsets.
  if (codePtr !== job.codePtr || offsetPtr !== job.offsetPtr ||
      !Number.isInteger(length) || length <= 0 || codePtr + length > buffer.byteLength ||
      (order.length && offsetPtr < codePtr + length && codePtr < offsetPtr + 4 * order.length) ||
      !Number.isInteger(probeOffset) || probeOffset <= 0 || probeOffset >= length ||
      ![removedLoads, foldedAdds, redirected, guards, tables, forwarded, repeats, carried, words, edges, escapes, swaps, deferred, cycles, lanes, biases]
        .every(n => Number.isInteger(n) && n >= 0) ||
      Object.entries(changes).some(([pass, n]) => (pass === job.pass) !== (n > 0)) ||
      (job.pass === 'tables' && !validTableSize(tables, 1)) ||
      (job.pass === 'word' && !validWordSize(saved, words)) ||
      (job.pass === 'edge' && !validEdgeSize(saved, edges, 1)) ||
      (job.pass === 'deferred' && (saved !== 5 * deferred || deferred > 63)) ||
      (job.pass === 'cycle' && !validCycleGrowth(-saved, 1, cycles)) ||
      (job.pass === 'lanes' && saved !== 5 * lanes) ||
      (escape && !validEscapeGrowth(-saved, 1, escapes)) ||
      (job.pass === 'swap' && !validSwapSize(saved, swaps, 1)) ||
      (repeat ? !validRepeatGrowth(-saved, 1, repeats, carried) : carried !== 0) ||
      (forward && !validForwardGrowth(-saved, 1, forwarded)) ||
      (!forward && !repeat && !escape && !cycles &&
        7 * removedLoads + 3 * foldedAdds + 6 * redirected + guards + tables > saved))
    throw Error('Invalid region result');

  // Each insertion moves later sites right, each deletion moves them
  // left. Distinct sites stay ordered and duplicate sites move together.
  const offsets = new Uint32Array(buffer, offsetPtr, order.length);
  const bytes = new Uint8Array(buffer, codePtr, length);
  const branches = cycles && checkCycles(code, bytes, cycles, probeOffset, order, job.relocs, offsets);
  const laneSites = lanes && checkLaneStores(code, bytes, lanes, probeOffset, order, job.relocs, offsets);
  const biasSites = biases && checkBiases(code, bytes, biases, probeOffset, order, job.relocs, offsets);
  if (escape) checkEscapes(code, bytes, escapes, probeOffset, order, job.relocs, offsets);
  const vectorSites = swaps && checkSwaps(code, bytes, swaps, probeOffset, order, job.relocs, offsets, job.pass);
  if (endian && saved !== 7 * vectorSites.loads.length + 11 * vectorSites.others.length - 10)
    throw Error('Invalid endian savings');
  // Keep a copy of each successful body's bytes and site offsets until
  // the next publication. Only the last set of offsets needs JS objects.
  const previous = job.result?.offsets;
  const sites = words ? new WordSites() : edges ? new EdgeSites() : deferred ? new DeferredSites() : undefined;
  let prior = -1, priorOutput = -1, shift = 0;
  for (let i = 0; i < order.length; ++i) {
    const index = order[i], original = job.relocs[index], offset = offsets[i];
    const from = previous ? previous[i] : original.offset;
    const delta = forward || repeat || escape || cycles ? offset - from : from - offset;
    const duplicate = from === prior;
    if (offset >= length || bytes[offset] !== code[original.offset] ||
        (duplicate ? offset !== priorOutput : offset <= priorOutput) ||
        (!swaps && !biases && (sites ? !duplicate && !sites.accept(original.kind, delta, code, bytes, offset) :
          delta < shift || delta > Math.abs(saved))))
      throw Error('Invalid lowered relocation');
    prior = from;
    priorOutput = offset;
    shift = delta;
  }
  // The worker may reuse both buffers as soon as this callback returns.
  if (sites && !sites.complete(saved, words || edges || deferred, probeOffset))
    throw Error('Inconsistent movement of lowered sites');
  if (words && (bytes[probeOffset] !== 0x20 ||
      !(bytes[probeOffset + 1] >= 9 && bytes[probeOffset + 1] < 40)))
    throw Error('Incomplete word access');
  if (job.pass === 'branches' && bytes[probeOffset] !== 0x0c) throw Error('Missing direct branch');
  if (job.pass === 'guards' && bytes[probeOffset] !== 0x20) throw Error('Missing MEM1 address');
  if (job.pass === 'tables' && bytes[probeOffset] !== 0x0e) throw Error('Missing dispatch table');
  if (forward && ![0x0c, 0x0d].includes(bytes[probeOffset])) throw Error('Missing forwarding branch');
  if (repeat && (![0x0c, 0x0d].includes(bytes[probeOffset]) ||
      bytes[probeOffset + 1] !== 0 || bytes[probeOffset + 2] !== 0x0b))
    throw Error('Missing repeat branch');
  const stats = {length, removedLoads, foldedAdds, probeOffset, redirected, guards,
    tables, forwarded, repeats, carried, words, edges, escapes, swaps, ...(deferred && {deferred, branches:sites.branches()}),
    ...(cycles && {cycles, branches}), ...(endian && {vectorSites}), ...(lanes && {lanes,laneSites}),
    ...(biases && {biases,biasSites})};
  if (job.stages) job.history[job.next - 1] = stats;
  job.result = {code:bytes.slice(), offsets:offsets.slice(), stats};
}

export class RegionWorker {
  #worker;
  #run;
  #pass;
  #job;
  #stages;

  constructor(module, pass, stages) {
    if ((pass === 'swap' || endianPass(pass)) && !supportsSwap()) throw Error('Swapped loads require relaxed SIMD');
    this.#pass = pass;
    this.#stages = stages;
    const imports = WebAssembly.Module.imports(module);
    if (imports.length !== 2 || !['read', 'publish'].every(name => imports.some(item =>
      item.module === 'region' && item.kind === 'function' && item.name === name)))
      throw Error('Invalid region worker imports');
    this.#worker = new WebAssembly.Instance(module, {region:{
      read:(code, offsets) => read(this.#job, code, offsets),
      publish:(...args) => publish(this.#job, ...args)
    }}).exports;
    const {memory} = this.#worker;
    const name = pass === 'endian_load' ? 'swap' : pass;
    const lower = this.#worker[name === 'registers' ? 'lower_v1' : name + '_v1'];
    this.#run = lower;
    if (!(memory?.buffer instanceof ArrayBuffer) || typeof lower !== 'function' || lower.length !== 2)
      throw Error('Invalid region worker exports');
  }

  run(fragment) {
    if (!this.#worker) throw Error('Region worker failed');
    if (this.#job) throw Error('Overlapping region jobs');
    const {code, relocs} = fragment;
    validate(code, relocs);
    const job = {code, relocs, pass:this.#pass, buffer:this.#worker.memory.buffer};
    if (this.#stages) {
      job.stages = this.#stages;
      job.next = 0;
      job.mask = 0;
      job.history = new Array(job.stages.length);
    }
    this.#job = job;
    try {
      const accepted = this.#run(code.length, relocs.length);
      if (this.#stages) {
        const fits = code.length > 0 && code.length <= 262144 && relocs.length <= 16384;
        if (accepted !== job.mask || Boolean(job.order) !== fits) throw Error('Inconsistent region worker status');
      } else if (accepted !== Number(Boolean(job.result))) throw Error('Inconsistent region worker status');
    } catch (error) {
      // A thrown import can bypass the Wasm stack frame's normal cleanup.
      this.#worker = undefined;
      throw error;
    } finally {
      this.#job = undefined;
    }
    if (!job.result) return {fragment, history:job.history};
    const {offsets, stats} = job.result;
    const mapped = new Array(relocs.length);
    for (let i = 0; i < mapped.length; ++i) {
      const index = job.order[i];
      mapped[index] = {...relocs[index], offset:offsets[i]};
    }
    const result = {...fragment, code:job.result.code, relocs:mapped};
    return {fragment:result, stats, pass:job.pass, history:job.history};
  }
}

export function passTotals(pass) {
  const totals = {fragments:0, changed:0, refused:0, removedLoads:0, foldedAdds:0, inputBytes:0, outputBytes:0};
  if (countKey(pass)) totals[countKey(pass)] = 0;
  if (pass === 'repeat') totals.carried = 0;
  return totals;
}

export function recordPass(totals, pass, inputBytes, stats) {
  ++totals.fragments;
  totals.inputBytes += inputBytes;
  totals.outputBytes += stats?.length ?? inputBytes;
  if (!stats) {
    ++totals.refused;
    return;
  }
  ++totals.changed;
  const counter = countKey(pass);
  if (counter) totals[counter] += stats[counter];
  if (pass === 'repeat') totals.carried += stats.carried;
  totals.removedLoads += stats.removedLoads;
  totals.foldedAdds += stats.foldedAdds;
}

export class RegionLowering {
  #worker;
  #pass;
  #onEdit;
  #totals;

  constructor(module, onEdit = fragment => fragment, pass = 'registers') {
    if (!Object.hasOwn(researchCounters, pass) && !timingPasses.includes(pass)) throw Error('Unknown region pass');
    if (typeof onEdit !== 'function') throw Error('Invalid region edit callback');
    this.#pass = pass;
    this.#totals = passTotals(pass);
    this.#onEdit = onEdit;
    this.#worker = new RegionWorker(module, pass);
  }

  lower(fragment) {
    const result = this.#worker.run(fragment);
    recordPass(this.#totals, this.#pass, fragment.code.length, result.stats);
    if (!result.stats) return fragment;
    // Instrument only after the worker call, after counting original bytes.
    return this.#onEdit(result.fragment, result.stats.probeOffset, result.stats.branches);
  }

  report() {
    return {...this.#totals};
  }
}
