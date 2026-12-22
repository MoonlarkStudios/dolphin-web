// SPDX-License-Identifier: GPL-2.0-or-later
// One source-bound replacement inside an existing region. Keep its
// complete original prefix as the slow path, including helper exits.
import {fragmentBinder, installRam, transfer} from './expressions.js';
import {RegionLowering} from './lower.js';
import {sameBody,stages} from './pipeline.js';

const matches = (code,at,expected) => expected.every((v,i) => code[at+i] === v);
const width = r => r.kind === 'hint' ? 1 : 5;

function emitter(module,name,limit) {
  return transfer(module,'scalar','publish',name,2,(buffer,ptr,length,words) => {
    if (length <= 8 || length > limit+8) throw Error('Invalid scalar code length');
    const view = new DataView(buffer,ptr,length);
    const heap = view.getUint32(0,true), hot = view.getUint32(4,true);
    const bytes = new Uint8Array(buffer,ptr+8,length-8).slice();
    const loads = words.some(w => w >>> 26 === 48);
    if (loads !== Boolean(heap) || hot <= 4 || hot >= bytes.length-3 ||
        (loads && (heap < 5 || heap+5 >= hot || !matches(bytes,heap-1,[65,128,128,128,128,0]))) ||
        !matches(bytes,0,[2,64,2,64]) || !matches(bytes,bytes.length-3,[12,1,11]))
      throw Error('Invalid scalar code');
    return {heap,hot,bytes};
  });
}

export function scalarEmitter(module,combined = false) {
  if (typeof combined !== 'boolean') throw Error('Invalid scalar guard mode');
  const emit = emitter(module,'scalar_prefix_v1',8192);
  return words => words instanceof Uint32Array && words.length >= 3 && words.length <= 64 ?
    emit(words,words.length,Number(combined)) : null;
}

export function scalarRunEmitter(module) {
  const emit = emitter(module,'scalar_run_v1',16384);
  return (words,loaded = 0) => words instanceof Uint32Array && words.length >= 2 && words.length <= 64 &&
    Number.isInteger(loaded) && loaded >= 0 && loaded <= 0xffff_ffff ? emit(words,words.length,loaded) : null;
}

function scanner(module,interior = false) {
  const name = interior ? 'scalar_run_slot_v1' : 'scalar_slot_v1';
  const scan = transfer(module,'scalar','publish',name,interior ? 6 : 4,(buffer,ptr,n) => {
    if (n < 24 || n > 4*260 || n%4) throw Error('Invalid scalar interval');
    const [start,end,loaded,count,...offsets] = new Uint32Array(buffer,ptr,n/4);
    if (count > (interior ? 192 : 128) || !count || count > offsets.length || (!interior && count === offsets.length))
      throw Error('Invalid scalar relocations');
    return {start,end,loaded,imports:offsets.slice(0,count),heaps:offsets.slice(count)};
  });
  return (code,pc,words,guarded = false,...extra) => {
    const bytes = new Uint8Array(words.byteLength+code.length);
    const view = new DataView(bytes.buffer);
    for (const [i,word] of words.entries()) view.setUint32(4*i,word,true);
    bytes.set(code,words.byteLength);
    return scan(bytes,bytes.length,pc,words.length,Number(guarded),...extra);
  };
}

// Share the exact suffix test with the offline coverage screen.
export function scalarSuffix(compare,branch) {
  return (compare >>> 26) === 63 && [0,64].includes(compare & 0x6007ff) && (branch >>> 26) === 16;
}

// The shared fragment binder already compares every analyzed PC and
// word to the live source. Retain the comparison and the conditional
// branch in the original suffix. Neither may be swallowed by a guard.
function prefix(fragment,packet,source,pc) {
  let at = 8;
  for (const entry of fragment.entries) {
    const n = packet[at+4];
    if (pc !== entry) {
      at += 5+12*n;
      continue;
    }
    if (!(packet[at+3]&8) || n < 5 || n > 66) return null;
    const first = (pc-fragment.entry)/4;
    const compare = source[first+n-2], branch = source[first+n-1];
    if (!scalarSuffix(compare,branch)) return null;
    for (let i=0;i<n-2;++i) {
      const op = at+5+12*i;
      if (packet[op+2] !== 1 || (packet[op+3]&0x83b) !== 0x800) return null;
    }
    return source.subarray(first,first+n-2);
  }
  return null;
}

function validInterval({code,relocs,heapBases},words,{start,end,loaded,imports,heaps},interior = false) {
  if (start < 19 || start >= end || end >= code.length) return false;
  const expected = [];
  let loads = 0;
  for (const w of words) {
    if (w >>> 26 === 48) {
      if (!interior && !(loaded & 1 << (w >>> 16 & 31))) return false;
      expected.push('lfs');
      ++loads;
    } else {
      if (interior && (w >>> 1 & 31) >= 28) expected.push('fma');
      expected.push('fp','fp');
    }
  }
  if (imports.length !== expected.length || heaps.length !== loads*2) return false;
  const helpers = new Map(imports.map((offset,i) => [offset,expected[i]]));
  const memory = new Map(heaps.map((offset,i) => [offset,i%2 ? 'l1_base' : 'ram_base']));
  for (const r of relocs) {
    const at = r.offset;
    if (at+width(r) <= start || at >= end) continue;
    if (at < start || at+width(r) > end) return false;
    if (r.kind === 'hint') {
      if (![4,13].includes(code[at])) return false;
    } else if (r.kind === 'import') {
      if (helpers.get(at) !== r.name || !matches(code,at-1,[16,128,128,128,128,0])) return false;
      helpers.delete(at);
    } else if (r.kind === 'heap' && r.form === 'const' && memory.get(at) === r.name) {
      const bytes = new Uint8Array(5);
      const main = r.name === 'ram_base';
      installRam(bytes,0,heapBases[main ? 0 : 1]);
      if (code[at-1] !== 65 || !matches(code,at,bytes)) return false;
      memory.delete(at);
    } else return false;
  }
  return !helpers.size && !memory.size;
}

// Every successful path skips exactly its own original instructions.
// All intervals share a private scratch frame and reinitialize every
// input. Address sites in the original bodies move only once.
function wrapRuns(f,edits,interior) {
  const size = edits.reduce((n,e) => n+e.bytes.length+1,f.code.length+2);
  if (!edits.length || size > 262144) return null;
  const code = new Uint8Array(size);
  // Extend the last i32 group through local 71. The original prefix
  // uses f32s at 72..104, the interior compiler uses f64s there.
  code.set(f.code.subarray(0,19));
  code[0] = 10;
  code[17] = 9;
  code.set([33,interior ? 0x7c : 0x7d],19);
  let from = 19, delta = 2;
  const sites = [], heaps = [];
  for (const {start,end,bytes,heap,hot,...stats} of edits) {
    if (start < from || end <= start || end >= f.code.length) return null;
    code.set(f.code.subarray(from,start),from+delta);
    const at = start+delta, fallback = at+bytes.length, resume = fallback+(end-start)+1;
    code.set(bytes,at);
    code.set(f.code.subarray(start,end),fallback);
    code[resume-1] = 11;
    if (heap) heaps.push(installRam(code,at+heap,f.heapBases[0]));
    sites.push({...stats,start:at,hot:at+hot,fallback,resume});
    delta += bytes.length+1;
    from = end;
  }
  code.set(f.code.subarray(from),from+delta);
  const relocs = f.relocs.map(r => {
    let offset = r.offset+2;
    for (const {start,end,bytes} of edits) {
      if (r.offset < start) break;
      offset += bytes.length+Number(r.offset >= end);
    }
    return {...r,offset};
  });
  relocs.push(...heaps);
  return {fragment:{...f,code,relocs},sites};
}

function wrap(f,{start,end},emitted,interior = false) {
  const result = wrapRuns(f,[{start,end,...emitted}],interior);
  return result && {fragment:result.fragment,...result.sites[0]};
}

function checkedGuards(input,final,passes) {
  const guarded = passes[0].lower(input);
  let expected = guarded;
  for (let i=1;i<passes.length;++i) expected = passes[i].lower(expected);
  return sameBody(expected,final) ? guarded : null;
}

// Later passes can replace the dispatch head, preventing a second
// original-frame scan. Reproduce all five stages for this owner only.
// Anchor at a verified helper. Require every byte and relocation in
// the reduced interval to survive the remaining passes intact.
function batchInterval(guarded,final,scan,pc,words,original) {
  if (!guarded) return null;
  const slot = scan(guarded.code,pc,words,true);
  if (!slot || !validInterval(guarded,words,slot,!!original) ||
      (original && slot.loaded !== original.loaded)) return null;
  const anchor = guarded.relocs.findIndex(r => r.kind === 'import' && r.offset === slot.imports[0]);
  if (anchor < 0) return null;
  const shift = final.relocs[anchor].offset-slot.imports[0];
  const start = slot.start+shift, end = slot.end+shift;
  if (start < 19 || end >= final.code.length ||
      !matches(final.code,start,guarded.code.subarray(slot.start,slot.end))) return null;
  for (const [i,r] of guarded.relocs.entries()) {
    const offset = final.relocs[i].offset;
    const before = r.offset+width(r) > slot.start && r.offset < slot.end;
    const after = offset+width(r) > start && offset < end;
    if (before !== after || (before && offset !== r.offset+shift)) return null;
  }
  return {start,end};
}

export function scalarBinder(module,host,pc,batch,combined = false) {
  const emit = scalarEmitter(module,combined), scan = scanner(module);
  let passes;
  return fragmentBinder({...host,source:true}, (input,packet,source,args,handoff) => {
    if (args[1] !== 0x72c00025 || args[2] !== 0x48270000 || args[3] !== 0x225b3795) return null;
    const words = prefix(input,packet,source,pc);
    if (!words) return null;
    const emitted = emit(words);
    if (!emitted) return null;
    const slot = scan(input.code,pc,words);
    if (!slot || !validInterval(input,words,slot)) return null;
    const {final,current} = handoff();
    let interval = slot;
    if (final !== input) {
      passes ??= stages.map(pass => new RegionLowering(batch,undefined,pass));
      interval = batchInterval(checkedGuards(input,final,passes),final,scan,pc,words);
    }
    return interval && current() ? wrap(final,interval,emitted) : null;
  });
}

// Compute the helper PC and cumulative charge from the requested
// occurrence. Overlapping analyzer entries can have different charges
// for the same word. The Rust verifier checks each call in both arms.
function runAt(fragment,packet,source,pc,start,length) {
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 2 || length > 64) return null;
  let at = 8;
  for (const entry of fragment.entries) {
    const count = packet[at+4];
    if (pc === entry) {
      if (!(packet[at+3]&8) || start+length > count) return null;
      let prior = 0;
      for (let i = 0;i < start+length;++i) {
        const op = at+5+12*i;
        if (i < start) {
          prior += packet[op+2];
          if (prior > 0xffff_ffff) return null;
        } else if (packet[op+2] !== 1 || (packet[op+3]&0x83b) !== 0x800) return null;
      }
      const first = (pc-fragment.entry)/4+start;
      return {words:source.subarray(first,first+length),prior};
    }
    at += 5+12*count;
  }
  return null;
}

function candidates(module) {
  const find = transfer(module,'scalar','publish','scalar_candidates_v1',1,(buffer,ptr,n,words) => {
    if (n%20 || n > 20*Math.floor(words.length/2)) throw Error('Invalid scalar candidate count');
    const edits = [];
    let last = 0;
    for (let i = 0;i < n;i+=20) {
      const [start,length,loads,fused,overwritten] = new Uint32Array(buffer,ptr+i,5);
      if (start < last || length > 64 || start+length > words.length || loads+2 > length ||
          fused+loads > length || overwritten >= length) throw Error('Invalid scalar candidate range');
      edits.push({start,length,loads,fused,overwritten});
      last = start+length;
    }
    return edits;
  });
  return (fragment,packet,source) => {
    const edits = [];
    let at = 8;
    for (const pc of fragment.entries) {
      const count = packet[at+4], first = (pc-fragment.entry)/4;
      if (count >= 2 && (packet[at+3]&8)) {
        const spans = find(source.subarray(first,first+count),count);
        for (const span of spans ?? []) edits.push({pc,...span});
      }
      at += 5+12*count;
    }
    return edits;
  };
}

// One fragment binding, live ownership check and independent batch
// reproduction per fragment. Bind every span in original coordinates
// before inserting any bytes. Original entry order need not be PC order.
function runBinder(module,host,batch,select,install) {
  const emit = scalarRunEmitter(module), locate = scanner(module,true);
  let passes;
  return fragmentBinder({...host,source:true}, (input,packet,source,args,handoff) => {
    if (args[1] !== 0x72c00025 || args[2] !== 0x48270000 || args[3] !== 0x225b3795) return null;
    const plans = select(input,packet,source);
    if (!plans.length) return null;
    const {final,current} = handoff();
    let guarded;
    if (final !== input) {
      passes ??= stages.map(pass => new RegionLowering(batch,undefined,pass));
      guarded = checkedGuards(input,final,passes);
      if (!guarded) return null;
    }
    const edits = [];
    for (const {pc,start,length,...stats} of plans) {
      const run = runAt(input,packet,source,pc,start,length);
      if (!run) continue;
      const {words,prior} = run;
      const scan = (code,entry,ops,reduced = false) => locate(code,entry,ops,reduced,start,prior);
      const slot = scan(input.code,pc,words);
      if (!slot || !validInterval(input,words,slot,true)) continue;
      const interval = guarded ? batchInterval(guarded,final,scan,pc,words,slot) : slot;
      if (!interval) continue;
      const emitted = emit(words,slot.loaded);
      if (!emitted) continue;
      edits.push({start:interval.start,end:interval.end,...emitted,...stats,pc,index:start,length});
    }
    return edits.length && current() ? install(final,edits.sort((a,b) => a.start-b.start)) : null;
  });
}

export function scalarRunBinder(module,host,pc,batch,start,length) {
  return runBinder(module,host,batch,() => [{pc,start,length}],(final,[edit]) =>
    wrap(final,edit,edit,true));
}

// A common worst-case marker budget makes admission independent of
// measurement mode. B and C remain disjoint subsets of the same D.
export function scalarBatchBinder(module,host,batch,id) {
  if (!['B','C','D','H'].includes(id)) throw Error('Invalid direct scalar arm');
  return runBinder(module,host,batch,candidates(module),(final,edits) => {
    const budget = edits.reduce((n,e) => n+e.bytes.length+1+42,final.code.length+2);
    if (budget > 262144 || final.relocs.length+edits.filter(e => e.heap).length > 16384) return null;
    return wrapRuns(final,edits.filter(e => e.loads ? id !== 'B' : id !== 'C'),true);
  });
}
