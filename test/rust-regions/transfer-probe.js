// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic only. Key sites by the dispatch label in the original Wasm,
// including overlapping guest suffixes. Keep private labels out of logs.
import {transfer} from './expressions.js';
import {transferMarkers} from './transfer-markers.js';

const capacity = 1 << 20;
const aligned = pc => Number.isInteger(pc) && pc >= 0 && pc <= 0xffffffff && pc % 4 === 0;
const direct = ['budget','capped','outer','nested','chained','refused','propagated',
  'mismatched','resumed','redispatched'];
const indirect = ['budget','first','target1','second','target2','other'];

// Check the scanner against the actual relocation table before arming
// the direct-to-stub marker. This decision uses post-claim ownership.
export function bindTransfers({code, relocs}, pairs, targets) {
  if (!pairs.length || pairs.length % 16 || pairs.length > 64*16)
    throw Error('Invalid transfer records');
  const calls = new Map(), jumps = new Map(), occupied = new Set(), entries = new Set();
  for (const {kind, offset, targetPc} of relocs) {
    if (kind === 'hint') continue;
    if (!Number.isInteger(offset) || offset < 1 || offset + 5 > code.length)
      throw Error('Invalid transfer relocation');
    for (let i = offset; i < offset+5; ++i) {
      if (occupied.has(i)) throw Error('Overlapping transfer relocation');
      occupied.add(i);
    }
    if (kind === 'call' || kind === 'jump') {
      if (!aligned(targetPc)) throw Error('Invalid transfer target');
      (kind === 'call' ? calls : jumps).set(offset-1,targetPc);
    }
  }
  const sites = [];
  let previous = 19;
  function check(at, op) {
    if (at <= previous || at >= code.length || occupied.has(at) ||
        (op !== undefined && code[at] !== op)) throw Error('Invalid transfer marker');
    previous = at;
  }
  for (let i = 0; i < pairs.length; i += 16) {
    const [start,pc,budget,kind,cap,depth,invoke,target,propagate,lr,mismatch,a,
      resume,b,redispatch,c] = pairs.subarray(i,i+16);
    if (!aligned(pc) || entries.has(pc)) throw Error('Duplicate transfer block');
    entries.add(pc);
    check(start);
    check(budget,0x0d);
    if (kind === 2) {
      check(cap,0x0c);
      if (code[cap-2] !== 0x21 || code[cap-1] !== 63 ||
          pairs.subarray(i+5,i+16).some(Boolean)) throw Error('Invalid indirect transfer');
      sites.push({kind:'indirect', pc, budget, branch:cap});
      continue;
    }
    if (kind !== 1 || depth !== 0x148a0 || a || b || c || !aligned(lr) ||
        jumps.get(cap) !== target || calls.get(invoke) !== target)
      throw Error('Unverified direct transfer');
    calls.delete(invoke);
    check(cap,0x12);
    check(invoke,0x10);
    check(propagate,0x20);
    check(mismatch,0x41);
    check(resume,0x41);
    if (redispatch) check(redispatch,0x41);
    sites.push({kind:'direct', pc, target, lr, local:targets.has(target), budget, cap,
      invoke, depth, propagate, mismatch, resume, redispatch});
  }
  if (calls.size) throw Error('Unaccounted direct call');
  return sites;
}

// A table or a loop in another block can make an owner unrecognizable
// to the original frame scanner. Follow its verified budget hint through
// the checked pipeline. Never infer offsets by searching output bytes.
// Only use on CheckedBatch results tied to the measured output proof.
// The suffix alone cannot verify the target computation before the charge.
export function relocateTransfers(prior,final,ranges,targets) {
  const check = ok => { if (!ok) throw Error('Unverified lowered transfer'); };
  check(ranges instanceof Uint32Array && ranges.length > 0 && !(ranges.length % 16) &&
    ranges.length <= 64*16 && prior.entry === final.entry && prior.entries === final.entries &&
    prior.heapBases === final.heapBases && prior.layout === final.layout &&
    prior.relocs.length === final.relocs.length && !final.cold &&
    prior.code.subarray(0,19).every((v,i) => final.code[i] === v));
  const pairs = ranges.slice();
  const hints = new Map();
  for (const [i,r] of prior.relocs.entries()) {
    const out = final.relocs[i];
    check(out.kind === r.kind && Number.isInteger(out.offset) && out.offset >= 0 &&
      out.offset < final.code.length && Object.keys(r).every(k => k === 'offset' || r[k] === out[k]));
    if (r.kind === 'hint')
      hints.set(r.offset,hints.has(r.offset) || r.likely !== false ? null : out.offset);
  }
  let previous = 19, previousOutput = 19, previousIndex = -1;
  for (let i = 0; i < pairs.length; i += 16) {
    const budget = ranges[i+2], begin = ranges[i+13], end = ranges[i+15];
    const anchor = hints.get(budget);
    const index = prior.entries.indexOf(ranges[i+1]);
    check(index > previousIndex);
    previousIndex = index;
    check(Number.isInteger(anchor) && previous < ranges[i] && ranges[i] <= begin &&
      begin < budget && budget < end && end < prior.code.length && prior.code[end] === 0x0b);
    const delta = anchor-budget;
    check(previousOutput < begin+delta && end+delta < final.code.length &&
      prior.code.subarray(begin,end+1).every((byte,k) => final.code[begin+delta+k] === byte));
    for (const [j,{offset}] of prior.relocs.entries()) {
      const to = final.relocs[j].offset;
      if ((offset >= begin && offset <= end) || (to >= begin+delta && to <= end+delta))
        check(to === offset+delta);
    }
    pairs[i+13] = pairs[i+15] = 0;
    previous = end;
    previousOutput = end+delta;
  }
  // Revalidate the original and relocated markers against their own
  // relocation tables before exposing any site to the instrumenter.
  bindTransfers(prior,pairs,targets);
  for (let i = 0; i < pairs.length; i += 16) {
    const delta = hints.get(pairs[i+2])-pairs[i+2];
    const begin = ranges[i+13], end = ranges[i+15];
    pairs[i] = begin+delta;
    for (const k of pairs[i+3] === 1 ? [2,4,6,8,10,12,14] : [2,4]) {
      if (k === 14 && !pairs[i+k]) continue;
      check(pairs[i+k] > begin && pairs[i+k] < end);
      pairs[i+k] += delta;
    }
  }
  return bindTransfers(final,pairs,targets);
}

export function transferProbe(core, census, instrumentFragment, increment, {channels = false} = {}) {
  if (typeof channels !== 'boolean') throw Error('Invalid transfer channels');
  const scanner = name => transfer(census,'census','sites',name,1,(buffer, ptr, pairs) => {
    if (pairs > 512 || ptr % 4) throw Error('Invalid transfer table');
    return new Uint32Array(buffer,ptr,2*pairs).slice();
  });
  const scan = scanner('transfers_v1');
  let ranges;
  // One arena lasts for the core lifetime. Word zero is the one-shot
  // pointer for the very next shared stub invocation on this CPU.
  const base = core._malloc(8*capacity) >>> 0;
  if (!base || base % 8 || base + 8*capacity > core.HEAPU8.byteLength)
    throw Error('Missing transfer counters');
  const view = () => new BigUint64Array(core.HEAPU8.buffer,base,capacity);
  view().fill(0n);
  // A pair of global counts per exit kind. Sharing across modules avoids
  // adding per-edge storage to the placement replay.
  const kinds = ['dispatch','jump','call'];
  const first = channels ? 1+2*kinds.length : 1;
  const addresses = channels ? Object.fromEntries(kinds.map((k,i) => [k,base+8+16*i])) : undefined;
  const markers = transferMarkers(base,increment,addresses);
  const names = new Set(), bodies = [];
  let next = first, sites = 0, calls = 0, skipped = 0, modules = 0;
  let sealed = false, failed = false, before, after;

  function insert(f, ops, name, lengths, targets, prior) {
    if (sealed || !/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) || names.has(name) ||
        parseInt(name.slice(-8),16) !== f.entry || !f.entries.includes(f.entry))
      throw Error('Invalid transfer name');
    names.add(name);
    const n = f.relocs.filter(r => r.kind === 'call').length;
    calls += n;
    const pairs = f.code.length <= 262144 && scan(f.code,f.code.length);
    let records = pairs ? bindTransfers(f,pairs,targets) : [];
    let recovered = false;
    if (prior && prior !== f && prior.code.length <= 262144) {
      ranges ??= scanner('transfer_ranges_v1');
      const original = ranges(prior.code,prior.code.length);
      if (original) {
        const moved = relocateTransfers(prior,f,original,targets);
        if (pairs && JSON.stringify(records) !== JSON.stringify(moved))
          throw Error('Lowered transfer disagrees with direct scan');
        recovered = !pairs;
        records = moved;
      }
    }
    const body = {name, entries:f.entries.slice(), bytes:f.code.length,
      ops:ops?.slice(), lengths:lengths?.slice(), skipped:records.length ? 0 : n, sites:[],
      ...(recovered && {recovered:true})};
    bodies.push(body);
    if (!records.length) {
      skipped += n;
      return f;
    }
    const counterBase = base + 8*next++;
    const edits = [{offset:19, address:counterBase}];
    for (const r of records) {
      const {kind,pc} = r;
      const start = next;
      next += kind === 'direct' ? direct.length : indirect.length;
      if (next > capacity) throw Error('Transfer arena exceeded');
      const mark = (offset,i,extra) => edits.push({offset,address:base+8*(start+i), ...extra});
      mark(r.budget,0,{edge:true});
      if (kind === 'direct') {
        mark(r.cap,1);
        mark(r.invoke,2,{depth:r.depth, external:!r.local});
        mark(r.propagate,6);
        mark(r.mismatch,7);
        mark(r.resume,8);
        if (r.redispatch) mark(r.redispatch,9);
        body.sites.push({kind,pc,start,local:r.local,target:r.target,lr:r.lr});
      } else {
        view()[start+2] = view()[start+4] = 1n;
        mark(r.branch,1,{indirect:true});
        body.sites.push({kind,pc,start});
      }
      ++sites;
    }
    return instrumentFragment({...f, sites:edits}, {counterBase,emit:markers.emit});
  }

  function report() {
    sealed = true;
    return {mode:'hits',pass:'transfer',bodies:bodies.length,sites,calls,skipped,modules,
      ...(channels && {channels})};
  }

  function snapshot() {
    report();
    if (after) throw Error('Duplicate transfer sample');
    const values = new Float64Array(next);
    const counters = view();
    let sum = 0;
    // Snapshot these six cells together. The subsequent per-site scan
    // may straddle more guest work. Never add stub counts to rustHits.
    for (let i = 1; i < first; ++i) {
      const n = Number(Atomics.load(counters,i));
      if (!Number.isSafeInteger(n) || (before && n < before[i])) throw Error('Invalid channel count');
      values[i] = n;
    }
    for (const b of bodies) for (const {kind,start} of b.sites) {
      const fields = kind === 'direct' ? direct : indirect;
      for (const [i,field] of fields.entries()) {
        const at = start+i;
        const value = Number(Atomics.load(counters,at));
        const key = field === 'target1' || field === 'target2';
        if (!Number.isSafeInteger(value) || (key ? value !== 1 && !aligned(value) :
            before && value < before[at])) throw Error('Invalid transfer value');
        if (key && before && before[at] !== 1 && value !== before[at])
          throw Error('Unstable transfer target');
        values[at] = value;
        if (['outer','nested','first','second','other'].includes(field)) sum += value;
      }
    }
    if (!Number.isSafeInteger(sum)) throw Error('Transfer count overflow');
    if (before) after = values;
    else before = values;
    return sum;
  }

  function channelCounts() {
    if (!channels || !after) throw Error('Missing channel counts');
    const delta = i => after[i]-before[i];
    return Object.fromEntries(kinds.map((k,i) => [k,{chained:delta(1+2*i),refused:delta(2+2*i)}]));
  }

  function results(start, count) {
    if (!after || !Number.isInteger(start) || start < 0 || !Number.isInteger(count) ||
        count < 1 || count > 64 || start + count > bodies.length)
      throw Error('Invalid transfer page');
    return bodies.slice(start,start+count).map(({ops,sites,...info}) => ({...info,
      ops:ops ? Array.from({length:ops.length/2}, (_, i) => [ops[2*i], ops[2*i+1]]) : null,
      sites:sites.map(({start:at,...site}) => {
        const fields = site.kind === 'direct' ? direct : indirect;
        for (const [i,field] of fields.entries()) {
          const n = after[at+i];
          site[field] = field.startsWith('target') ? (n === 1 ? null : n) : n-before[at+i];
        }
        if (site.kind === 'direct') site.invoked = site.outer + site.nested;
        return site;
      })
    }));
  }

  function checked(fn) {
    return (...args) => {
      if (failed) throw Error('Incomplete transfer probe');
      try { return fn(...args); } catch (error) { failed = true; throw error; }
    };
  }
  function group(fragments,original = fragments) {
    if (original.length !== fragments.length) throw Error('Missing transfer sources');
    const targets = new Set(fragments.flatMap(f => f.entries));
    let i = 0;
    return checked((f,ops,name,lengths) => {
      if (fragments[i] !== f || !original[i]) throw Error('Incorrect transfer order');
      return insert(f,ops,name,lengths,targets,original[i++]);
    });
  }
  return {group:checked(group), emit:checked(markers.stub), record:checked(() => ++modules),
    report:checked(report), snapshot:checked(snapshot), results:checked(results),
    ...(channels && {channels:checked(channelCounts)})};
}
