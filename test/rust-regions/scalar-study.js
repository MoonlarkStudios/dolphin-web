// SPDX-License-Identifier: GPL-2.0-or-later
// Private gameplay experiment. Keep the public pair owner intact.
// Only sampled primaries with a complete, independently bound source
// can receive additional directly compiled runs.
import {installRam} from './expressions.js';
import {copyPacket} from './live-blocks.js';
import {placedSnapshot} from './placement-proof.js';
import {scalarBatchBinder} from './scalar-prefix.js';
import {copyWords} from './source-snapshot.js';

function check(ok,stage) {
  if (!ok) throw Error('Invalid scalar study '+stage);
}

const width = n => n < 128 ? 1 : n < 16384 ? 2 : 3;
const counters = () => ({runs:0,math:0,fused:0,overwritten:0,reads:0,bytes:0,digest:null});

// Each mixed run adds one RAM relocation. The pinned assembler stores
// a length-prefixed "region-heap" name, two bases, a site count and a
// little-endian u32 per site. Account for the section size once per module.
export function scalarHeapGrowth(fragments,runs) {
  if (!runs) return 0;
  let before = 12+3*4;
  for (const f of fragments) for (const r of f.relocs) if (r.kind === 'heap') before += 4;
  const length = bytes => Math.ceil((32-Math.clz32(bytes))/7);
  return 4*runs+length(before+4*runs)-length(before);
}

async function digest(parts) {
  if (!parts.length) return null;
  const bytes = await new Blob(parts).arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return Array.from(hash,b => b.toString(16).padStart(2,'0')).join('');
}

// Use the source occurrence and the actual emitted bytes before counter
// insertion. Normalize the relocated RAM base and exclude offsets that
// change when the other family is installed in the same owner.
function record(parts,totals,fragment,site) {
  const {pc,index,length,loads,fused,overwritten,start,fallback,hot} = site;
  const body = fragment.code.slice(start,fallback);
  const heaps = fragment.relocs.filter(r => r.offset >= start && r.offset < fallback);
  check(heaps.length === Number(loads > 0),'direct relocations');
  for (const r of heaps) {
    check(r.kind === 'heap' && r.name === 'ram_base' && r.form === 'const','run heap');
    installRam(body,r.offset-start,0);
  }
  parts.push(Uint32Array.of(fragment.entry,pc,index,length,loads,fused,overwritten,hot-start,body.length),body);
  ++totals.runs;
  totals.math += length-loads;
  totals.reads += loads;
  totals.fused += fused;
  totals.overwritten += overwritten;
  totals.bytes += body.length;
}

export function bindScalarStudy(core,api,compiler,batch,id,instrumentSites,pairEntry,entries) {
  const enabled = ['B','C','D','H'].includes(id), probe = id === 'H';
  const sampled = new Set(entries), saved = new WeakMap();
  check((enabled || id === 'P' || id === 'A') && sampled.size && sampled.size === entries.length &&
    (probe ? typeof instrumentSites === 'function' : instrumentSites === undefined),'setup');
  const pointer = probe ? core._malloc(32) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe ||
    pointer && pointer%8 === 0 && pointer+32 <= buffer.byteLength),'memory');
  const visits = probe && new BigUint64Array(buffer,pointer,4);
  if (probe) visits.fill(0n);
  let bases, failed = false, sealed = false;
  const arithmetic = [], loads = [], outputs = [];
  const totals = {id,fragments:0,skipped:0,changed:0,arithmetic:counters(),loads:counters(),
    added:0,marked:0,bodyBytes:0,hintBytes:0,heapBytes:0,setupMs:0,digest:null};

  function identity() {
    const {compilerVersion,codegenMask} = api.coreAotKeyParts(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0, heapBases = api.coreHeapBases(core);
    check(buffer === core.HEAPU8.buffer && core._DolphinWeb_AotRamReady() &&
      compilerVersion === 0x72c00025 && codegenMask === 0x48270000 && layout === 0x225b3795 &&
      Array.isArray(heapBases) && heapBases.length === 2 &&
      heapBases.every(b => Number.isInteger(b) && b > 0 && !(b%4) && b < buffer.byteLength),'core');
    bases ??= heapBases.slice();
    check(bases.every((b,i) => b === heapBases[i]),'bases');
    return {compilerVersion,codegenMask,layout,heapBases};
  }
  const readWords = (pc,n) => copyWords(buffer,bases[0],pc,pc+4*n);
  const bind = enabled && scalarBatchBinder(compiler,{identity,readWords,regionHash:api.regionHash},batch,id);

  // A failed unit can be retried or swallowed by the optimizer. Never
  // return a successful measurement receipt after that happens.
  function guard(fn) {
    return (...args) => {
      check(!failed && !sealed,'state');
      failed = true;
      const result = fn(...args);
      failed = false;
      return result;
    };
  }

  const capture = guard((m,plan,result) => {
    const {entry,ranges,hash} = plan, {fragment} = result;
    if (!enabled || entry === pairEntry || !sampled.has(entry) || !hash || ranges.length !== 1 ||
        fragment.entries.includes(pairEntry)) return;
    const [start,end] = ranges[0];
    if (start !== entry || entry < 0x80000000 || !Number.isInteger(end) || end%4 ||
        end <= entry || end > Math.min(entry+1024,0x81800000)) return;
    check(m === core && entry === result.entry && fragment.entry === entry && !saved.has(fragment.code),'capture');
    const packet = copyPacket(core);
    if (!packet) return;
    identity();
    const compile = bind({...result,ranges,hash,packet},readWords(entry,(end-entry)/4));
    if (compile) saved.set(fragment.code,{entry,plan,hash,ranges,fragment,compile});
  });

  const remember = guard((plan,result) => {
    const key = result.fragment?.code, job = saved.get(key);
    if (!job) return;
    check(!job.completed && job.plan === plan && job.fragment === result.fragment && result.entry === job.entry,
      'final translation');
    job.completed = result;
  });

  function eligible(job) {
    const {entry,plan,hash,ranges,fragment,completed:r} = job;
    return r && plan.entry === entry && plan.hash === hash && plan.ranges === ranges &&
      r.fragment === fragment && r.entry === entry && !r.reason && !r.codeChanged && !r.resume &&
      !r.oversize && !r.budgetRefused && !r.continuations?.length;
  }

  function edit(original,source) {
    ++totals.fragments;
    if (original.entry === pairEntry || original.entries.includes(pairEntry)) {
      ++totals.skipped;
      return source;
    }
    const job = saved.get(original.code);
    if (!job) return source;
    saved.delete(original.code);
    check(job.completed,'missing final translation');
    if (!eligible(job)) return source;
    const result = job.compile(original,source);
    if (!result) return source;
    check(eligible(job),'handoff');
    const {fragment,sites} = result;
    const markers = [];
    for (const site of sites) {
      const load = site.loads > 0;
      record(load ? loads : arithmetic,load ? totals.loads : totals.arithmetic,fragment,site);
      if (probe) {
        const address = pointer+(load ? 16 : 0);
        markers.push({offset:site.hot,address},{offset:site.fallback,address:address+8});
      }
    }
    const bytes = placedSnapshot(fragment);
    outputs.push(Uint32Array.of(bytes.length),bytes);
    const output = probe ? instrumentSites({...fragment,sites:markers}) : fragment;
    ++totals.changed;
    totals.added += fragment.code.length-source.code.length;
    totals.marked += output.code.length-fragment.code.length;
    totals.bodyBytes += width(output.code.length)-width(source.code.length);
    const seen = new Set();
    for (const [i,r] of source.relocs.entries()) if (r.kind === 'hint') {
      const at = output.relocs[i].offset, branch = source.code[r.offset];
      check(!seen.has(at) && (branch === 4 || branch === 13) && output.code[at] === branch,'hint');
      seen.add(at);
      totals.hintBytes += width(at)-width(r.offset);
    }
    return output;
  }

  const lower = guard((claimed,paired) => {
    check(claimed.length === paired.length && core.HEAPU8.buffer === buffer,'owners');
    const start = performance.now();
    const prior = totals.loads.runs;
    const result = claimed.map((original,i) => edit(original,paired[i]));
    totals.heapBytes += scalarHeapGrowth(paired,totals.loads.runs-prior);
    totals.setupMs += performance.now()-start;
    return result;
  });

  async function report() {
    check(!failed && !sealed && totals.skipped === 1,'ownership');
    sealed = true;
    failed = true;
    [totals.digest,totals.arithmetic.digest,totals.loads.digest] =
      await Promise.all([outputs,arithmetic,loads].map(digest));
    outputs.length = arithmetic.length = loads.length = 0;
    identity();
    failed = false;
    return totals;
  }

  function snapshot() {
    check(probe && sealed && !failed && buffer === core.HEAPU8.buffer,'snapshot');
    return Array.from({length:4},(_,i) => Number(Atomics.load(visits,i)));
  }
  return {capture,remember,lower,report,snapshot};
}
