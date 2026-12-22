// SPDX-License-Identifier: GPL-2.0-or-later
// Private benchmark only. Keep the original entry and every caller. All
// arms compile the same candidate, including the two shadow controls.
import {fragmentBinder} from './expressions.js';
import {copyPacket} from './live-blocks.js';
import {directBody,pairedBinder} from './paired-body.js';
import {placedSnapshot} from './placement-proof.js';
import {copyWords} from './source-snapshot.js';

function check(ok,stage) {
  if (!ok) throw Error('Invalid public pair '+stage);
}

async function digest(bytes) {
  const result = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(result),b => b.toString(16).padStart(2,'0')).join('');
}

// All offsets in these fragments fit in a three-byte unsigned LEB.
const width = n => n < 128 ? 1 : n < 16384 ? 2 : 3;

// The only other fields that can change width are the sizes of the
// code section and, when offsets grow, the branch hint section.
export function markerGrowth({after,marked,hintBytes},growth) {
  const extra = growth-marked-hintBytes-(width(after+marked)-width(after));
  return extra >= 0 && extra <= 1+Number(hintBytes > 0);
}

export function bindPublicPair(core,api,compiler,{mode,recipe},instrumentSites) {
  const {entry,source} = recipe;
  const probe = mode === 'hits';
  check(['control','timing','hits'].includes(mode) && (probe ?
    typeof instrumentSites === 'function' : instrumentSites === undefined),'mode');
  check(Number.isSafeInteger(entry) && entry%4 === 0 && entry >= 0x80000000 &&
    entry+51*4 <= 0x81800000 && typeof source === 'string' && /^[a-f0-9]{64}$/.test(source),'selection');
  const emit = pairedBinder(compiler,compiler);
  const pointer = probe ? core._malloc(32) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe ||
    pointer && pointer%8 === 0 && pointer+32 <= buffer.byteLength),'memory');
  const counters = probe && new BigUint64Array(buffer,pointer,4);
  if (probe) counters.fill(0n);
  let bases, compile, receipt, failed = false, sealed = false;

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
  const bind = fragmentBinder({identity,readWords,regionHash:api.regionHash,source:true},
    (fragment,packet,words,args,resolve) => {
      const {current,final} = resolve();
      check(current() && packet[12] === 51,'owner');
      const edit = directBody(emit,{fragment,packet,words,final},51);
      check(current() && edit.fragment.relocs.length === final.relocs.length+edit.links,'emission');
      return {edit,final,words:words.slice(0,51)};
    });

  // An optimizer may recover from a translation error. Disqualify the
  // entire launch if it ever bypasses the selected owner.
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
    if (plan.entry !== entry && result.entry !== entry) return;
    const {ranges,hash} = plan, {fragment} = result;
    const [start,end] = ranges[0] ?? [];
    check(core === m && !compile && !receipt && plan.entry === entry && result.entry === entry &&
      ranges.length === 1 && start === entry && Number.isInteger(end) && end%4 === 0 &&
      end >= entry+51*4 && end <= Math.min(entry+1024,0x81800000),'range');
    identity();
    const apply = bind({...result,ranges,hash,packet:copyPacket(core)},readWords(entry,(end-entry)/4));
    check(apply,'source');
    compile = (claimed,lowered) => {
      check(plan.entry === entry && plan.hash === hash && plan.ranges === ranges &&
        result.entry === entry && result.fragment === fragment && !result.reason &&
        !result.codeChanged && !result.resume && !result.oversize && !result.budgetRefused &&
        !result.continuations?.length,'stale plan');
      return apply(claimed,lowered);
    };
  });

  const lower = guard((claimed,lowered) => {
    const owners = claimed.flatMap((f,i) => f.entry === entry || f.entries.includes(entry) ? [i] : []);
    if (!owners.length) return lowered;
    const [index] = owners;
    check(!receipt && owners.length === 1 && claimed.length === lowered.length,'claim');
    const bound = compile?.(claimed[index],lowered[index]);
    check(bound,'binding');
    const {edit:{fragment,edits:[{start,bytes,markers}]},final,words} = bound;
    const before = final.code.length, after = fragment.code.length;
    check(after === before+4+bytes.length && markers.length === 4,'growth');
    let output = fragment, hintBytes = 0;
    if (probe) {
      // Assign addresses before sorting. The four bins are hot, cold,
      // interpreted and fallback, in that order.
      const sites = markers.map((at,i) => ({offset:start+at,address:pointer+8*i}));
      output = instrumentSites({...fragment,sites:sites.sort((a,b) => a.offset-b.offset)});
      // The assembler encodes one offset per branch hint. Exclude
      // ambiguous inputs instead of charging a dropped hint twice.
      const seen = new Set();
      for (const [i,r] of fragment.relocs.entries()) if (r.kind === 'hint') {
        const at = output.relocs[i].offset, branch = fragment.code[r.offset];
        check(!seen.has(at) && (branch === 0x04 || branch === 0x0d) && output.code[at] === branch,'hint');
        seen.add(at);
        hintBytes += width(at)-width(r.offset);
      }
    }
    receipt = {before,after,marked:output.code.length-after,hintBytes,words,
      input:placedSnapshot(final),output:placedSnapshot(fragment)};
    if (mode === 'control') return lowered;
    const result = lowered.slice();
    result[index] = output;
    return result;
  });

  async function report() {
    check(!failed && !sealed && receipt,'incomplete');
    sealed = true;
    failed = true;
    identity();
    const {input,output,words,before,after,marked,hintBytes} = receipt;
    const [original,candidate,program] = await Promise.all([input,output,words].map(digest));
    check(program === source,'source digest');
    identity();
    failed = false;
    return {mode,input:original,output:candidate,source,before,after,marked,hintBytes};
  }
  function snapshot() {
    check(probe && sealed && !failed && buffer === core.HEAPU8.buffer,'snapshot');
    return Array.from({length:4},(_,i) => Number(Atomics.load(counters,i)));
  }
  return {capture,lower,report,snapshot};
}
