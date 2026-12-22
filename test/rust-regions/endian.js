// SPDX-License-Identifier: GPL-2.0-or-later
// Terminal pass over the claimed and lowered fragments. All arms leave
// the single direct owner intact, including its original C++ fallback.
import {RegionWorker} from './lower.js';

const modes = {B:'load', C:'other', D:'both', H:'both'};
const width = n => n < 128 ? 1 : n < 16384 ? 2 : 3;

function check(ok, stage) {
  if (!ok) throw Error('Invalid endian ' + stage);
}

export function lowerEndian(module) {
  const workers = new Map();
  return (source, mode) => {
    check(['load','other','both'].includes(mode), 'mode');
    if (!workers.has(mode)) workers.set(mode, new RegionWorker(module, 'endian_' + mode));
    const {fragment, stats} = workers.get(mode).run(source);
    const sites = stats?.vectorSites ?? {loads:[], others:[]};
    return {fragment, loads:sites.loads.length, others:sites.others.length, sites};
  };
}

// Branch hints are stored separately by the assembler. Count changes in
// the encoded widths of their offsets separately from body edits.
function hints(source, output) {
  let delta = 0;
  const seen = new Set();
  for (const [i,r] of source.relocs.entries()) if (r.kind === 'hint') {
    const at = output.relocs[i].offset, branch = source.code[r.offset];
    check(!seen.has(at) && (branch === 4 || branch === 13) && output.code[at] === branch, 'hint');
    seen.add(at);
    delta += width(at) - width(r.offset);
  }
  return delta;
}

// An optional independent pass varies in B/D alongside the complete
// reversal pass in C/D. H observes one site per class per owner. Insert the first
// counter before the second pass so no pre-rewrite offsets are reused.
export function bindEndian(core, module, id, instrumentSites, entry, firstPass) {
  const probe = id === 'H';
  check([undefined,'lanes','bias'].includes(firstPass) && ['A','B','C','D','P','H'].includes(id) && Number.isInteger(entry) &&
    (probe ? typeof instrumentSites === 'function' : instrumentSites === undefined), 'selection');
  const run = lowerEndian(module);
  const initial = firstPass && ['B','D','H'].includes(id) && new RegionWorker(module,firstPass);
  const mode = firstPass ? ['C','D','H'].includes(id) && 'both' : modes[id];
  const [count,bodies,sitesKey] = firstPass === 'bias' ?
    ['biases','biasBodies','biasSites'] : ['lanes','laneBodies','laneSites'];
  const pointer = probe ? core._malloc(16) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe ||
    pointer && pointer % 8 === 0 && pointer + 16 <= buffer.byteLength), 'memory');
  const counters = probe && new BigUint64Array(buffer, pointer, 2);
  if (probe) counters.fill(0n);
  let failed = false, sealed = false;
  const totals = {id, fragments:0, skipped:0, changed:0, loads:0, others:0,
    loadBodies:0, otherBodies:0, marked:0, bodyBytes:0, hintBytes:0, setupMs:0,
    ...(firstPass && {[count]:0,[bodies]:0,vectorBodies:0})};

  function mark(fragment, markers) {
    const output = instrumentSites({...fragment,sites:markers});
    totals.marked += output.code.length - fragment.code.length;
    return output;
  }

  function edit(source) {
    ++totals.fragments;
    if (source.entry === entry || source.entries.includes(entry)) {
      ++totals.skipped;
      return source;
    }
    let output = source;
    if (initial) {
      const {fragment,stats} = initial.run(source);
      if (stats) {
        totals[count] += stats[count];
        ++totals[bodies];
        output = probe ? mark(fragment,[{offset:stats[sitesKey][0],address:pointer}]) : fragment;
      }
    }
    if (mode) {
      const {fragment,loads,others,sites} = run(output,mode);
      if (loads || others) {
        totals.loads += loads;
        totals.others += others;
        totals.loadBodies += Number(loads > 0);
        totals.otherBodies += Number(others > 0);
        if (firstPass) ++totals.vectorBodies;
        output = fragment;
        if (probe) {
          const first = [sites.loads[0],sites.others[0]].filter(Number.isInteger).sort((a,b) => a-b);
          const markers = firstPass ? [{offset:first[0],address:pointer+8}] :
            first.map(offset => ({offset,address:offset === sites.loads[0] ? pointer : pointer+8}));
          output = mark(fragment,markers);
        }
      }
    }
    if (output === source) return source;
    ++totals.changed;
    totals.bodyBytes += width(output.code.length) - width(source.code.length);
    totals.hintBytes += hints(source,output);
    return output;
  }

  function lower(fragments) {
    check(!failed && !sealed && buffer === core.HEAPU8.buffer, 'state');
    failed = true;
    const start = performance.now();
    const result = fragments.map(edit);
    totals.setupMs += performance.now() - start;
    failed = false;
    return result;
  }
  function report() {
    check(!failed && !sealed && totals.skipped === 1 && buffer === core.HEAPU8.buffer, 'ownership');
    sealed = true;
    return {...totals};
  }
  function snapshot() {
    check(probe && sealed && !failed && buffer === core.HEAPU8.buffer, 'snapshot');
    return [0,1].map(i => Number(Atomics.load(counters,i)));
  }
  return {lower,report,snapshot};
}
