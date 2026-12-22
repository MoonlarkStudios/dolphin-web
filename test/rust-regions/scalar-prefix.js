// SPDX-License-Identifier: GPL-2.0-or-later
// One source-bound replacement inside an existing region. Keep its
// complete original prefix as the slow path, including helper exits.
import {fragmentBinder, installRam, transfer} from './expressions.js';
import {RegionLowering} from './lower.js';
import {sameBody,stages} from './pipeline.js';

const matches = (code,at,expected) => expected.every((v,i) => code[at+i] === v);
const width = r => r.kind === 'hint' ? 1 : 5;

export function scalarEmitter(module,combined = false) {
  if (typeof combined !== 'boolean') throw Error('Invalid scalar guard mode');
  const emit = transfer(module,'scalar','publish','scalar_prefix_v1',2,(buffer,ptr,length) => {
    if (length <= 8 || length > 8200) throw Error('Invalid scalar prefix length');
    const view = new DataView(buffer,ptr,length);
    const heap = view.getUint32(0,true), hot = view.getUint32(4,true);
    const bytes = new Uint8Array(buffer,ptr+8,length-8).slice();
    if (heap < 5 || heap+5 >= hot || hot >= bytes.length-3 ||
        !matches(bytes,0,[2,64,2,64]) || !matches(bytes,heap-1,[65,128,128,128,128,0]) ||
        !matches(bytes,bytes.length-3,[12,1,11])) throw Error('Invalid scalar prefix');
    return {heap,hot,bytes};
  });
  return words => words instanceof Uint32Array && words.length >= 3 && words.length <= 64 ?
    emit(words,words.length,Number(combined)) : null;
}

function scanner(module) {
  const scan = transfer(module,'scalar','publish','scalar_slot_v1',4,(buffer,ptr,n) => {
    if (n < 24 || n > 4*260 || n%4) throw Error('Invalid scalar interval');
    const [start,end,loaded,count,...offsets] = new Uint32Array(buffer,ptr,n/4);
    if (count > 128 || count >= offsets.length) throw Error('Invalid scalar relocations');
    return {start,end,loaded,imports:offsets.slice(0,count),heaps:offsets.slice(count)};
  });
  return (code,pc,words,guarded = false) => {
    const bytes = new Uint8Array(words.byteLength+code.length);
    const view = new DataView(bytes.buffer);
    for (const [i,word] of words.entries()) view.setUint32(4*i,word,true);
    bytes.set(code,words.byteLength);
    return scan(bytes,bytes.length,pc,words.length,Number(guarded));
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

function validInterval({code,relocs,heapBases},words,{start,end,loaded,imports,heaps}) {
  if (start < 19 || start >= end || end >= code.length) return false;
  const expected = [];
  let loads = 0;
  for (const w of words) {
    if (w >>> 26 === 48) {
      if (!(loaded & 1 << (w >>> 16 & 31))) return false;
      expected.push('lfs');
      ++loads;
    } else expected.push('fp','fp');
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

function wrap(f,{start,end},{bytes,heap,hot}) {
  const size = f.code.length+bytes.length+3;
  if (size > 262144) return null;
  const code = new Uint8Array(size);
  // Extend the last i32 group through local 71, then append f32s 72..104.
  code.set(f.code.subarray(0,19));
  code[0] = 10;
  code[17] = 9;
  code.set([33,0x7d],19);
  code.set(f.code.subarray(19,start),21);
  const at = start+2, fallback = at+bytes.length, resume = fallback+(end-start)+1;
  code.set(bytes,at);
  code.set(f.code.subarray(start,end),fallback);
  code[resume-1] = 11;
  code.set(f.code.subarray(end),resume);
  const relocs = f.relocs.map(r => ({...r,offset:r.offset+2+
    (r.offset >= start ? bytes.length : 0)+Number(r.offset >= end)}));
  relocs.push(installRam(code,at+heap,f.heapBases[0]));
  return {fragment:{...f,code,relocs},start:at,hot:at+hot,fallback,resume};
}

// Later passes can replace the dispatch head, preventing a second
// original-frame scan. Reproduce all five stages for this owner only.
// Anchor at a verified helper. Require every byte and relocation in
// the reduced interval to survive the remaining passes intact.
function batchInterval(input,final,scan,pc,words,passes) {
  const guarded = passes[0].lower(input);
  const slot = scan(guarded.code,pc,words,true);
  if (!slot || !validInterval(guarded,words,slot)) return null;
  let expected = guarded;
  for (let i=1;i<passes.length;++i) expected = passes[i].lower(expected);
  if (!sameBody(expected,final)) return null;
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
      interval = batchInterval(input,final,scan,pc,words,passes);
    }
    return interval && current() ? wrap(final,interval,emitted) : null;
  });
}
