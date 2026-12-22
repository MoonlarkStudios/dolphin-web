// SPDX-License-Identifier: GPL-2.0-or-later
// Bind a PPR1 translation to its actual entry claim. The only persistent
// output is a normal assembled region, subject to CPU-side revalidation.
import {pairedEmitter} from './emit.js';

const base = 0x80000000, limit = 0x81800000;
const count = 51, mask = 0x48270000, layout = 0x225b3795;
const supported = key => key?.compilerVersion === 0x72e00026 && key.codegenMask === mask;
const aligned = n => Number.isInteger(n) && n > 0 && n%4 === 0;
const same = (a,b) => a.length === b?.length && a.every((v,i) => v === b[i]);
const single = (f,entry) => f.entry === entry && f.layout === layout && !f.cold &&
  Array.isArray(f.entries) && f.entries.length === 1 && f.entries[0] === entry;

function readSource(buffer,ram,entry,end) {
  const source = new Uint32Array(buffer,ram+entry-base,(end-entry)/4);
  const copy = new Uint32Array(source.length);
  const bytes = new DataView(copy.buffer);
  for (let i=0;i<copy.length;++i) {
    copy[i] = Atomics.load(source,i);
    copy[i] = bytes.getUint32(4*i,false);
  }
  return copy;
}

function complete({plan,result,fragment,entry,end,hash}) {
  return plan.entry === entry && plan.hash === hash && plan.ranges.length === 1 &&
    plan.ranges[0].length === 2 && plan.ranges[0][0] === entry && plan.ranges[0][1] === end &&
    result.entry === entry && result.fragment === fragment && !result.reason && !result.codeChanged &&
    !result.resume && !result.oversize && !result.budgetRefused &&
    (result.continuations === undefined ||
      (Array.isArray(result.continuations) && !result.continuations.length));
}

// Batch lowering can move relocation sites but cannot change their
// identities, add imports or change ownership of the underlying body.
function matches(draft,owner,moved) {
  const {fragment,entry,code,relocs} = draft;
  if (!single(owner,entry) || owner.heapBases !== fragment.heapBases ||
      !(owner.code instanceof Uint8Array) || owner.code.length > 262144 ||
      !Array.isArray(owner.relocs) || owner.relocs.length !== relocs.length) return false;
  if (!moved && (owner.code !== draft.original || owner.relocs !== draft.sites || !same(code,owner.code)))
    return false;
  return relocs.every((r,i) => {
    const next = owner.relocs[i], {offset} = next;
    const width = r.kind === 'hint' ? 1 : 5;
    return Number.isInteger(offset) && offset >= 19 &&
      offset+width <= owner.code.length && (r.kind !== 'dispatch' || offset === owner.code.length-32) &&
      same(code.subarray(r.offset,r.offset+width),owner.code.subarray(offset,offset+width)) &&
      Object.keys(r).length === Object.keys(next).length &&
      Object.keys(r).every(k => (moved && k === 'offset') || next[k] === r[k]);
  });
}

// All operations are synchronous, scoped to this core and optional. A
// malformed packet, stale owner or normal Rust refusal keeps the current
// lowering. Never use a compiler instance again after a trap.
export function createDirect(core,key,module,{signal,coreAotKeyParts,coreHeapBases,regionHash}) {
  let buffer, bases, emit;
  const drafts = new WeakMap();
  function current() {
    return !signal.aborted && core.HEAPU8.buffer === buffer && core._DolphinWeb_AotRamReady() &&
      core._DolphinWeb_FusedMadd() === 1 && supported(coreAotKeyParts(core)) &&
      (core._DolphinWeb_AotLayoutHash() >>> 0) === layout && same(bases,coreHeapBases(core));
  }

  function start() {
    if (signal.aborted || !supported(key) || key.layout !== layout) return;
    buffer = core.HEAPU8.buffer;
    bases = coreHeapBases(core).slice();
    if (!(buffer instanceof SharedArrayBuffer) || bases.length !== 2 ||
        !bases.every(n => aligned(n) && n < buffer.byteLength) ||
        bases[0]+limit-base > buffer.byteLength || !current()) return;
    const ptr = core._malloc(16) >>> 0;
    if (!ptr) return;
    try {
      core._DolphinWeb_JitStateLayout(ptr);
      if (same([0,4,752,1],new Uint32Array(buffer,ptr,4))) emit = pairedEmitter(module);
    } finally {
      core._free(ptr);
    }
  }

  // The translation buffer is borrowed until the next call to the core.
  // Copy only a complete, hash-bound candidate while its proof is fresh.
  function capture(m,plan,fragment,at) {
    if (m !== core || !aligned(at) || at+4 > buffer.byteLength ||
        new Uint32Array(buffer,at,1)[0] !== 0x31525050 || at+4*(6+count) > buffer.byteLength) return;
    const proof = new Uint32Array(buffer,at,6+count).slice();
    const [,entry,end,lo,hi,flags] = proof;
    const {hash,ranges} = plan;
    const {code,relocs} = fragment;
    if (!aligned(entry) || !aligned(end) || entry < base || end > limit ||
        end < entry+4*count || end > entry+4*256 || entry !== plan.entry || flags !== mask ||
        !Array.isArray(ranges) || ranges.length !== 1 || !Array.isArray(ranges[0]) ||
        !same([entry,end],ranges[0]) || typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash) ||
        !(lo || hi) || lo !== parseInt(hash.slice(8),16) || hi !== parseInt(hash.slice(0,8),16) ||
        !single(fragment,entry) || !same(bases,fragment.heapBases) ||
        !(code instanceof Uint8Array) || !(code.buffer instanceof ArrayBuffer) ||
        !code.length || code.length > 262144 || !Array.isArray(relocs) || relocs.length > 16384 ||
        relocs.filter(r => r.kind === 'dispatch').length !== 1 ||
        !current()) return;
    const words = readSource(buffer,bases[0],entry,end);
    if (!same(proof.subarray(6),words.subarray(0,count)) ||
        regionHash(pc => words[(pc-entry)/4],ranges) !== hash) return;
    drafts.set(code,{entry,end,hash,plan,fragment,words,original:code,sites:relocs,
      code:code.slice(),relocs:relocs.map(r => ({...r}))});
  }

  function remember(plan,result) {
    const draft = drafts.get(result.fragment?.code);
    if (!draft) return;
    draft.result = result;
    if (plan !== draft.plan || !complete(draft)) drafts.delete(draft.original);
  }

  function lower(claims,lowered) {
    if (claims.length !== lowered.length) return lowered;
    let out = lowered;
    for (let i=0;i<claims.length;++i) {
      const owner = claims[i], final = lowered[i];
      const draft = drafts.get(owner.code);
      if (!draft) continue;
      drafts.delete(owner.code);
      const {entry,end,words,fragment} = draft;
      const valid = () => draft.result && complete(draft) && current() &&
        same(bases,fragment.heapBases) && matches(draft,fragment,false) && matches(draft,owner,false) &&
        (final === owner || (final.entries === owner.entries && matches(draft,final,true))) &&
        same(words,readSource(buffer,bases[0],entry,end));
      if (!valid()) continue;
      const result = emit(owner,final,words.subarray(0,count));
      if (!result || !valid()) continue;
      if (out === lowered) out = lowered.slice();
      out[i] = result;
    }
    return signal.aborted ? lowered : out;
  }

  function attempt(action,fallback) {
    if (!emit || signal.aborted) return fallback;
    try {
      return action();
    } catch {
      emit = undefined;
      return fallback;
    }
  }
  try {
    start();
  } catch {
    emit = undefined;
  }
  return {
    get supported() { return !!emit && !signal.aborted; },
    capture:(...args) => attempt(() => capture(...args)),
    remember:(...args) => attempt(() => remember(...args)),
    lower:(claims,lowered = claims) => attempt(() => lower(claims,lowered),lowered)
  };
}
