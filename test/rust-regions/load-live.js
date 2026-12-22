// SPDX-License-Identifier: GPL-2.0-or-later
// Compile both load groups after the batch in every arm. Only the probe
// inserts counters. Timing arms choose their edits before assembly.
import {copyPacket} from './live-blocks.js';
import {loadGroupBinder,markLoadGroup,padLoadGroup} from './load-groups.js';
import {placedSnapshot} from './placement-proof.js';
import {copyWords} from './source-snapshot.js';

function check(ok,stage) {
  if (!ok) throw Error('Invalid load probe at '+stage);
}
const address = n => Number.isSafeInteger(n) && !(n%4) && n >= 0x80000000 && n < 0x81800000;
const same = (a,b) => a.length === b.length && a.every((v,i) => v === b[i]);

// Commit the unmarked outputs in fixed target order. Each snapshot
// includes its own length, normalized heap relocations and entry list.
export async function loadDigest(fragments) {
  const bytes = await new Blob(fragments.map(placedSnapshot)).arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),v => v.toString(16).padStart(2,'0')).join('');
}

export function bindLoadProbe(core,api,{analysis,census},{owners,targets},instrumentSites,mode = 'probe') {
  const probe = mode === 'probe';
  check(probe ? typeof instrumentSites === 'function' :
    instrumentSites === undefined && ['neither','first','second','both','padded'].includes(mode),'mode');
  check(Array.isArray(owners) && owners.length === 10 && Array.from(owners).every(address) &&
    new Set(owners).size === owners.length && Array.isArray(targets) && targets.length === 2 &&
    Array.from(targets).every(t => t && owners.includes(t.owner) && address(t.pc)) &&
    targets[0].owner !== targets[1].owner && targets[0].pc !== targets[1].pc,'selection');
  const roster = owners.slice();
  const selected = targets.map(({owner,pc}) => ({owner,pc,index:roster.indexOf(owner)}));
  const pointer = probe ? core._malloc(96) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe || pointer && !(pointer%8) &&
    pointer+96 <= buffer.byteLength),'counters');
  const counters = probe ? new BigUint64Array(buffer,pointer,12) : undefined;
  counters?.fill(0n);
  let bases, applied, failed = false, sealed = false;

  function identity() {
    const {compilerVersion,codegenMask} = api.coreAotKeyParts(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0, heapBases = api.coreHeapBases(core);
    check(buffer === core.HEAPU8.buffer && core._DolphinWeb_AotRamReady() &&
      compilerVersion === 0x72c00025 && codegenMask === 0x48270000 && layout === 0x225b3795 &&
      Array.isArray(heapBases) && heapBases.length === 2 &&
      heapBases.every(b => Number.isInteger(b) && b > 0 && !(b%4) && b < buffer.byteLength),'core');
    bases ??= heapBases.slice();
    check(same(bases,heapBases),'bases');
    return {compilerVersion,codegenMask,layout,heapBases};
  }
  const readWords = (entry,n) => copyWords(buffer,bases[0],entry,entry+4*n);
  const host = {identity,readWords,regionHash:api.regionHash};

  // The upstream optimizer can continue after a failed unit. Never
  // accept a report from a partially captured or re-entered session.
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
    const {entry,fragment} = result;
    const part = selected.find(t => t.owner === entry);
    if (!part) return;
    const {ranges,hash} = plan;
    const [start,end] = ranges[0] ?? [];
    check(!part.compile && !applied && core === m && entry === plan.entry &&
      fragment.entry === entry && ranges.length === 1 && start === entry &&
      address(end-4) && end > start && end-start <= 1024 && fragment.entries.includes(part.pc),'range');
    identity();
    const packet = copyPacket(core);
    const words = readWords(start,(end-start)/4);
    const bind = loadGroupBinder(census,analysis,host,part.pc);
    const compile = bind({...result,packet,hash,ranges},words);
    check(compile,'source');
    part.compile = (claimed,lowered) => {
      check(plan.entry === entry && plan.hash === hash && plan.ranges === ranges &&
        result.entry === entry && result.fragment === fragment && !result.codeChanged &&
        !result.reason && !result.oversize && !result.resume && !result.budgetRefused &&
        !result.continuations?.length,'stale plan');
      return compile(claimed,lowered);
    };
  });

  const lower = guard((claimed,lowered) => {
    if (!claimed.some(f => roster.includes(f.entry))) return lowered;
    check(!applied && same(roster,claimed.map(f => f.entry)) &&
      same(roster,lowered.map(f => f.entry)),'roster');
    const output = lowered.slice(), edits = [];
    let added = 0, markers = 0;
    for (const [i,{index,pc,compile}] of selected.entries()) {
      const edit = compile?.(claimed[index],lowered[index]);
      check(edit?.sites.length === 1 && edit.sites[0].pc === pc && edit.sites[0].loads === 3,'group');
      const f = edit.fragment;
      edits.push(f);
      added += f.code.length-lowered[index].code.length;
      if (probe) {
        output[index] = markLoadGroup(edit,pointer+48*i,instrumentSites);
        markers += output[index].code.length-f.code.length;
      } else if (mode === 'padded') {
        output[index] = padLoadGroup(edit,lowered[index]);
      } else if (mode === 'both' || mode === (i === 0 ? 'first' : 'second')) {
        output[index] = f;
      }
    }
    applied = {edits,added,markers,installed:selected.map(({index}) => output[index])};
    return output;
  });

  async function report() {
    check(!failed && !sealed && applied,'incomplete');
    sealed = true;
    identity();
    const {edits,added,markers,installed} = applied;
    return {mode,added,markers,emission:await loadDigest(edits),
      ...(!probe && {applied:await loadDigest(installed)})};
  }

  function snapshot() {
    check(sealed && !failed && buffer === core.HEAPU8.buffer,'snapshot');
    return loadSnapshot(index => Atomics.load(counters,index));
  }
  return {capture,lower,report,...(probe && {snapshot})};
}

// One CPU writer. Read completions first and starts last. If the
// counts agree, no group was pending or started between the reads.
// A closing suffix alone could conceal a late fallback helper.
export function loadSnapshot(read) {
  const values = [];
  for (const offset of [0,6]) {
    for (let i=0;i<256;++i) {
      const suffix = read(offset+5);
      const row = Array.from({length:6},(_,j) => read(offset+j));
      const [starts,fast,done,slow] = row;
      if (starts !== read(offset) || starts !== suffix || starts !== row[5] ||
          fast !== done || starts !== fast+slow) continue;
      const counts = row.map(Number);
      check(counts.every(n => Number.isSafeInteger(n) && n >= 0),'count');
      values.push(...counts);
      break;
    }
    check(values.length === offset+6,'snapshot drift');
  }
  return values;
}
