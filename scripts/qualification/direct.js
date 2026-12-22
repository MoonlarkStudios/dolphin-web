// SPDX-License-Identifier: GPL-2.0-or-later
// Private qualification package only. The lab translator appends a
// borrowed LAB1 trailer to each successful translation. It never enters
// the assembler, the installation queue or a qualification receipt.
import {coreAotKeyParts, coreHeapBases} from '../devices/aot-orchestrator.js';
import {regionHash} from '../devices/aot-plan.js';
import {instrumentSites} from './emit.js';
import {compiler,eligible,labels} from './backend.js';
import {placedSnapshot} from './placement-proof.js';
import {copyWords} from './source-snapshot.js';

const mem1 = 0x80000000;

function check(ok) {
  if (!ok) throw Error('Invalid direct qualification');
}

// Bound both lengths before copying from the reusable translation buffer.
function analysis(buffer, at, plan, fragment, key) {
  check(Number.isSafeInteger(at) && at > 0 && at % 4 === 0 && at+8 <= buffer.byteLength);
  const [tag,length] = new Uint32Array(buffer,at,2);
  check(tag === 0x3142414c);
  if (!length) return;
  check(length >= 25 && length <= 13+256*12 && at+8+4*length <= buffer.byteLength);
  const packet = new Uint32Array(buffer,at+8,length);
  const {entry,hash,ranges} = plan;
  const end = ranges?.[0]?.[1];
  check(packet[0] === 0x31414e41 && packet[1] === length && packet[2] === entry &&
    packet[3] === key.codegenMask && packet[4] === key.layout &&
    typeof hash === 'string' && /^[0-9a-f]{16}$/.test(hash) && (packet[5] || packet[6]) &&
    packet[5] === parseInt(hash.slice(8),16) && packet[6] === parseInt(hash.slice(0,8),16) &&
    packet[7] === 1 && packet[8] === entry && length === 13+12*packet[12] &&
    fragment.entry === entry && fragment.entries.length === 1 && fragment.entries[0] === entry &&
    Array.isArray(ranges) && ranges.length === 1 && Array.isArray(ranges[0]) &&
    ranges[0].length === 2 && ranges[0][0] === entry && entry >= mem1 && entry % 4 === 0 &&
    Number.isInteger(end) && end % 4 === 0 && end <= mem1+(24<<20) &&
    end >= entry+4*packet[12] && end <= entry+4*256);
  return packet;
}

function complete({entry,hash,end,plan,result,fragment}) {
  return plan.entry === entry && plan.hash === hash && plan.ranges?.length === 1 &&
    plan.ranges[0]?.length === 2 && plan.ranges[0][0] === entry && plan.ranges[0][1] === end &&
    result.entry === entry && result.fragment === fragment && !result.reason &&
    !result.codeChanged && !result.resume && !result.oversize && !result.budgetRefused &&
    (result.continuations === undefined ||
      (Array.isArray(result.continuations) && !result.continuations.length));
}

export function directCompiler(core, key, census, worker, apply, mark = false) {
  // Both direct backends currently require FPRF off. On Dolphin's other
  // verified layout keep every C++ region and withhold direct admission.
  // Never treat an unknown mask, layout or version as a valid fallback.
  const supported = key?.codegenMask === 0x48270000 && key.layout === 0x225b3795;
  const fprf = key?.codegenMask === 0xc8270000 && key.layout === 0x9ad4b883;
  check(typeof apply === 'boolean' && typeof mark === 'boolean' && (!mark || apply) &&
    key?.compilerVersion === 0x72c00025 && (supported || fprf) && census instanceof WebAssembly.Module &&
    worker instanceof WebAssembly.Module);
  const buffer = core.HEAPU8.buffer;
  const heapBases = coreHeapBases(core);
  check(heapBases.length === 2 && heapBases.every(n =>
    Number.isInteger(n) && n > 0 && n % 4 === 0 && n < buffer.byteLength) &&
    heapBases[0]+(24<<20) <= buffer.byteLength);
  const state = core._malloc(16) >>> 0;
  check(state);
  try {
    core._DolphinWeb_JitStateLayout(state);
    const fields = new Uint32Array(buffer,state,4);
    check([0,4,752,1].every((v,i) => fields[i] === v));
  } finally {
    core._free(state);
  }

  function identity() {
    const current = coreAotKeyParts(core);
    const bases = coreHeapBases(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0;
    check(current?.compilerVersion === key.compilerVersion && current.codegenMask === key.codegenMask &&
      layout === key.layout && core.HEAPU8.buffer === buffer && core._DolphinWeb_AotRamReady() &&
      heapBases.every((n,i) => n === bases[i]));
    return {...current,layout,heapBases};
  }
  identity();
  const readWords = (entry,count) => core._DolphinWeb_AotRamReady() ?
    copyWords(buffer,heapBases[0],entry,entry+4*count) : null;
  const bind = compiler(census,worker,{identity,readWords,regionHash});
  const drafts = new WeakMap(), primary = new WeakMap();
  let receipt;
  const totals = {captured:0,packets:0,candidates:0,groups:0,fragments:0,matched:0,changed:0,
    inputBytes:0,outputBytes:0};

  // Installed modules retain these addresses for the core's lifetime.
  // One CPU updates them. A read can straddle an invocation.
  const address = mark ? core._malloc(8*labels.length) >>> 0 : 0;
  check(!mark || (address && address % 8 === 0 && address+8*labels.length <= buffer.byteLength));
  const counters = mark && new BigUint64Array(buffer,address,labels.length);
  if (mark) counters.fill(0n);

  function capture(m,plan,fragment,trailer) {
    check(m === core && core.HEAPU8.buffer === buffer && !drafts.has(fragment.code) &&
      !primary.has(fragment.code));
    ++totals.captured;
    const packet = analysis(buffer,trailer,plan,fragment,key);
    if (!packet) return;
    ++totals.packets;
    if (!supported || !eligible(packet)) return;
    const {entry,hash,ranges} = plan;
    const end = ranges[0][1];
    const compile = bind({entry,hash,ranges,fragment,packet:packet.slice()},
      readWords(entry,(end-entry)/4));
    if (!compile) return;
    ++totals.candidates;
    drafts.set(fragment.code,{entry,hash,end,fragment,compile});
  }

  // Continuation selection, retries and entry claiming all occur after
  // capture. Carry forward only this primary's original code object.
  function remember(plan,result) {
    const code = result.fragment.code;
    const draft = drafts.get(code);
    drafts.delete(code);
    check(!primary.has(code));
    if (!draft) return;
    const job = {...draft,plan,result};
    if (complete(job)) primary.set(code,job);
  }

  function replace(owner) {
    const job = primary.get(owner.code);
    primary.delete(owner.code);
    if (!job || !complete(job)) return owner;
    const result = job.compile(owner);
    if (!result) return owner;
    ++totals.matched;
    // Compare the verified owner and complete draft even in the arm
    // discarding it. Commit both before optional marker insertion.
    if (totals.matched === 1) {
      const before = placedSnapshot(owner), after = placedSnapshot(result.fragment);
      const header = new TextEncoder().encode(JSON.stringify([
        job.entry,job.end,job.hash,totals.groups,totals.fragments,before.length,after.length
      ]));
      const bytes = new Uint8Array(header.length+before.length+after.length);
      bytes.set(header);
      bytes.set(before,header.length);
      bytes.set(after,header.length+before.length);
      receipt = crypto.subtle.digest('SHA-256',bytes).then(hash =>
        Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('')).catch(() => null);
    }
    if (!apply) return owner;
    ++totals.changed;
    if (!mark) return result.fragment;
    const sites = labels.map((label,i) => ({offset:result[label],address:address+8*i}));
    return instrumentSites({...result.fragment,sites:sites.sort((a,b) => a.offset-b.offset)});
  }

  function lower(fragments) {
    check(Array.isArray(fragments) && fragments.length);
    if (!supported) {
      identity();
      check(fragments.every(f => f.layout === key.layout));
    }
    ++totals.groups;
    return fragments.map(owner => {
      const output = replace(owner);
      ++totals.fragments;
      totals.inputBytes += owner.code.length;
      totals.outputBytes += output.code.length;
      return output;
    });
  }

  function report() {
    check(core.HEAPU8.buffer === buffer);
    const result = {...totals};
    if (mark) labels.forEach((label,i) => { result[label] = Number(Atomics.load(counters,i)); });
    check(Object.values(result).every(Number.isSafeInteger));
    return result;
  }

  // AotOptimizer can catch individual failures. A failed hook must not
  // leave a partial receipt or allow a later unit to look successful.
  let failed = false;
  const guarded = fn => (...args) => {
    check(!failed);
    failed = true;
    const value = fn(...args);
    failed = false;
    return value;
  };
  return {supported,capture:guarded(capture),remember:guarded(remember),lower:guarded(lower),report:guarded(report),
    proof:async () => {
      const hash = await receipt;
      check(!failed && totals.matched === 1 && hash);
      return hash;
    }};
}
