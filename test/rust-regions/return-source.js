// SPDX-License-Identifier: GPL-2.0-or-later
// Bind the two public owners before constructing a private call target.
import {fragmentBinder} from './expressions.js';
import {copyPacket} from './live-blocks.js';
import {copyWords} from './source-snapshot.js';

function check(ok,stage) {
  if (!ok) throw Error('Unverified private return '+stage);
}

export function returnSource(core,api,entries) {
  check(Array.isArray(entries) && entries.length === 2 && entries[0] !== entries[1] &&
    [...entries].every(pc => Number.isInteger(pc) && pc%4 === 0 && pc >= 0x80000000 &&
      pc < 0x81800000),'selection');
  const selected = new Set(entries), captures = new Map(), accepted = new Map();
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer,'memory');
  let bases;

  function identity() {
    const {compilerVersion,codegenMask} = api.coreAotKeyParts(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0, heapBases = api.coreHeapBases(core);
    check(buffer === core.HEAPU8.buffer && core._DolphinWeb_AotRamReady() &&
      compilerVersion === 0x72c00025 && codegenMask === 0x48270000 && layout === 0x225b3795 &&
      Array.isArray(heapBases) && heapBases.length === 2 &&
      [...heapBases].every(b => Number.isInteger(b) && b > 0 && b%4 === 0 && b < buffer.byteLength),'core');
    bases ??= heapBases.slice();
    check(bases.every((b,i) => b === heapBases[i]),'bases');
    return {compilerVersion,codegenMask,layout,heapBases};
  }
  // Verify every analyzer occurrence against the full range. This includes
  // overlapping suffixes and also protects gaps with no analyzed words.
  const readWords = (pc,n) => copyWords(buffer,bases[0],pc,pc+4*n);
  const bind = fragmentBinder({identity,readWords,regionHash:api.regionHash,source:true},
    (_fragment,_packet,_words,_args,resolve,live) => {
      const {current} = resolve();
      return () => live() && current();
    });

  function capture(m,plan,result) {
    const {entry,fragment} = result;
    if (!selected.has(entry) && !selected.has(plan.entry) && !selected.has(fragment?.entry)) return;
    check(m === core && entry === plan.entry && entry === fragment?.entry &&
      !captures.has(entry),'capture');
    const {hash,ranges} = plan;
    check(Array.isArray(ranges) && ranges.length === 1 && Array.isArray(ranges[0]),'ranges');
    const [start,end] = ranges[0];
    check(start === entry && Number.isInteger(end) && end%4 === 0 && end > entry &&
      end <= Math.min(entry+1024,0x81800000),'extent');
    // The next translation may immediately reuse the analyzer's buffer.
    const packet = copyPacket(m);
    identity();
    const compile = bind({...result,hash,ranges,packet},readWords(entry,(end-entry)/4));
    check(compile,'source');
    function complete(final) {
      return final?.entry === entry && final.fragment === fragment && !final.reason &&
        !final.codeChanged && !final.resume && !final.oversize && !final.budgetRefused &&
        !final.budgetCharged && (final.continuations === undefined ||
          (Array.isArray(final.continuations) && !final.continuations.length));
    }
    const accept = (request,final) => check(request === plan && complete(final),'translation');
    function resolve(owner,lowered) {
      const current = compile(owner,lowered);
      check(current,'owner');
      return () => check(plan.entry === entry && plan.hash === hash && plan.ranges === ranges &&
        complete(result) && complete(accepted.get(entry)) && current(),'stale source');
    }
    captures.set(entry,{accept,resolve});
  }

  // Continuation growth can return a new result after the analyzer
  // buffer was reused. Match its fragment to the captured translation.
  function remember(plan,result) {
    const {entry} = plan;
    if (!selected.has(entry) && !selected.has(result.entry) && !selected.has(result.fragment?.entry)) return;
    check(captures.has(entry) && !accepted.has(entry),'acceptance');
    captures.get(entry).accept(plan,result);
    accepted.set(entry,result);
  }

  function verify(claimed,lowered) {
    check(accepted.size === 2 && Array.isArray(claimed) && Array.isArray(lowered) &&
      claimed.length === lowered.length,'group');
    const checks = [];
    for (const [entry,{resolve}] of captures) {
      const i = claimed.findIndex(f => f.entry === entry);
      check(i >= 0 && lowered[i]?.entry === entry,'claim');
      const owner = claimed[i], final = lowered[i];
      const current = resolve(owner,final);
      checks.push(() => {
        check(claimed[i] === owner && lowered[i] === final,'handoff');
        for (const group of [claimed,lowered])
          check(group.every((f,j) => j === i || (f.entry !== entry && !f.entries.includes(entry))),'ownership');
        current();
      });
    }
    // Recheck both snapshots after resolving the second owner and again
    // when the caller has finished assembling the proposed replacement.
    const recheck = () => { for (const current of checks) current(); };
    recheck();
    return recheck;
  }

  return {capture,remember,verify};
}
