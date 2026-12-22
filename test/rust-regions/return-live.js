// SPDX-License-Identifier: GPL-2.0-or-later
// Only the admission probe may allocate counters or install markers.
import {BatchPipeline} from './pipeline.js';
import {privateReturnBuilder} from './private-return.js';
import {returnSource} from './return-source.js';
import {returnSnapshot} from './return-counters.js';

const aligned = pc => Number.isInteger(pc) && !(pc%4) && pc >= 0x80000000 && pc < 0x81800000;
const same = (a,b) => a.length === b.length && a.every((v,i) => v === b[i]);
const modes = ['cpp','original','copy','budget'];
const variants = [...modes,'marked'];
function check(ok,stage) {
  if (!ok) throw Error('Invalid private return probe at '+stage);
}

// Put the marker before the depth test, at the capped tail call and in
// each decoder arm. A fixed-width pointer keeps instruction sizes stable
// across allocations. No continuation can enter the middle of a pair.
export function markReturn(edit,base,instrumentSites) {
  const {caller,fragments,accepted,fallback,edits:{cap}} = edit;
  const from = fragments[caller], {code} = from;
  check(Number.isInteger(base) && base > 0 && !(base%8) && base+32 <= 2**32 &&
    same([65,192,0,79,4,64],code.subarray(cap-25,cap-19)) && code[cap] === 18 &&
    accepted > cap && code[accepted] === 5 && fallback === accepted+1 && code[fallback] === 32,'markers');
  const pointer = [65,128|base&127,128|base>>>7&127,128|base>>>14&127,128|base>>>21&127,base>>28&127];
  const sites = [cap-25,cap,accepted,fallback].map((offset,i) => ({offset,address:base+8*i}));
  const changed = instrumentSites({...from,sites},{base,pointer});
  check(changed.code.length === code.length+84 && changed.cold === from.cold,'width');
  return fragments.with(caller,changed);
}

// Commit complete modules, including every other owner, the table,
// names, heap sites, branch hints, and the private body. Only base
// addresses are normalized using the pinned player's relocation reader.
async function moduleProof({patchRegionHeap},module) {
  const bytes = patchRegionHeap(module,{ramBase:0x20000,l1Base:0x30000});
  check(WebAssembly.validate(bytes),'module');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return {bytes:bytes.length,digest:Array.from(hash,n => n.toString(16).padStart(2,'0')).join('')};
}

export async function returnProof(api,original,copy,budget,instrumentSites,claimed) {
  const marked = markReturn(budget,0x10000000,instrumentSites);
  const arms = {cpp:claimed,original,copy:copy.fragments,budget:budget.fragments,marked}, proof = {};
  for (const key of variants) proof[key] = await moduleProof(api,api.assemble(arms[key]));
  return proof;
}

export function bindReturnProbe(core,api,{worker,census,lowering},recipe,instrumentSites,mode = 'probe') {
  const probe = mode === 'probe';
  check(probe ? typeof instrumentSites === 'function' : modes.includes(mode) && instrumentSites === undefined,'mode');
  const {caller,callee,pc,proof} = recipe;
  const roster = Array.from(recipe.owners);
  check(roster.length === 10 && roster.every(aligned) && new Set(roster).size === roster.length &&
    roster.includes(caller) && roster.includes(callee) && caller !== callee && aligned(pc) &&
    proof && Object.keys(proof).length === variants.length &&
    variants.every(k => Object.hasOwn(proof,k) && Number.isSafeInteger(proof[k]?.bytes) &&
      proof[k].bytes > 0 && Object.keys(proof[k]).length === 2 &&
      typeof proof[k].digest === 'string' && /^[a-f0-9]{64}$/.test(proof[k].digest)),'recipe');
  const expected = Object.fromEntries(variants.map(k => [k,{...proof[k]}]));
  const build = (probe || mode === 'copy' || mode === 'budget') && privateReturnBuilder(worker,census);
  const source = returnSource(core,api,[caller,callee]);
  const base = probe ? core._malloc(32) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe ||
    (base && !(base%8) && base+32 <= buffer.byteLength)),'memory');
  const counters = probe && new BigUint64Array(buffer,base,4);
  if (probe) counters.fill(0n);
  let failed = false, sealed = false, busy = false, receipt;
  function ready() {
    check(!sealed && !failed && buffer === core.HEAPU8.buffer,'state');
  }
  function observe(callback) {
    return (...args) => {
      try {
        ready();
        callback(...args);
      } catch (e) {
        failed = true;
        throw e;
      }
    };
  }
  function continuation(entry) {
    if (entry === caller || entry === callee) failed = true;
    ready();
  }
  function verify(key,actual) {
    check(actual.bytes === expected[key].bytes && actual.digest === expected[key].digest,'proof');
  }
  async function assemble(claimed,lowered,unit,link) {
    try {
      ready();
      if (mode === 'cpp') check(claimed === lowered,'unlowered group');
      if (!claimed.some(f => roster.includes(f.entry))) return await link(lowered);
      check(!busy && !receipt && same(roster,claimed.map(f => f.entry)) &&
        same(roster,lowered.map(f => f.entry)) && [caller,callee].every(pc =>
          unit.members.filter(f => f.entry === pc).length === 1),'roster');
      busy = true;
      const current = source.verify(claimed,lowered);
      const index = roster.indexOf(caller);
      check(lowered[index].entries.includes(pc) && lowered[roster.indexOf(callee)].entries.length === 1,'pair');
      function edit(kind) {
        const candidate = build(lowered,pc,kind,{original:claimed[index],lowering});
        check(candidate?.caller === index && candidate.fragments[index].relocs.some(r =>
          r.kind === 'privateCall' && r.targetPc === callee),'pair');
        return candidate;
      }
      let arm = lowered;
      if (probe) {
        const copy = edit('copy'), budget = edit('budget');
        current();
        const actual = await returnProof(api,lowered,copy,budget,instrumentSites,claimed);
        for (const key of variants) verify(key,actual[key]);
        // Only the local shadow uses a placeholder counter address.
        arm = markReturn(budget,base,instrumentSites);
      } else if (mode === 'cpp') {
        // Prove comparability with the pinned batch for this group alone.
        // No shadow fragment is passed to the optimizer's linker.
        const batch = new BatchPipeline(lowering);
        const shadow = claimed.map(f => batch.lower(f));
        verify('original',await moduleProof(api,api.assemble(shadow)));
      } else if (mode !== 'original') {
        arm = edit(mode).fragments;
      }
      ready();
      current();
      const local = api.assemble(arm);
      const output = await link(arm);
      check(output instanceof Uint8Array && output.length === expected[probe ? 'marked' : mode].bytes &&
        same(local,output) && WebAssembly.validate(output),'assembly');
      if (!probe) {
        verify(mode,await moduleProof(api,output));
        check(same(local,output),'assembly');
      }
      ready();
      current();
      // The probe checks every commitment. Timed launches check only the
      // linked variant and retain the common recipe for cross-run checks.
      receipt = {mode,proof:expected};
      busy = false;
      return output;
    } catch (e) {
      failed = true;
      throw e;
    }
  }
  function report() {
    ready();
    check(receipt && !busy,'incomplete');
    sealed = true;
    return receipt;
  }
  function snapshot() {
    check(sealed && !failed && buffer === core.HEAPU8.buffer,'snapshot');
    return returnSnapshot(i => Atomics.load(counters,i));
  }
  return {capture:observe(source.capture),remember:observe(source.remember),continuation,assemble,report,
    ...(probe ? {snapshot} : {})};
}
