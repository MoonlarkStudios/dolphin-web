// SPDX-License-Identifier: GPL-2.0-or-later
// Private analysis link. Each source remains an independently claimed
// owner. Only complete runs in one installation unit may share code.
import {fragmentBinder} from './expressions.js';
import {copyPacket} from './live-blocks.js';
import {placedSnapshot} from './placement-proof.js';
import {registerModes,registerRunCompiler,runProbe,usesLanes} from './register-run.js';
import {copyWords} from './source-snapshot.js';

const check = (ok,why) => { if (!ok) throw Error('Invalid register run '+why); };
const same = (a,b) => a.length === b.length && a.every((n,i) => n === b[i]);
const address = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff && n % 4 === 0;

async function digest(rows) {
  const bytes = new TextEncoder().encode(JSON.stringify(rows));
  const hash = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('');
}

// Number by direction and then by register, independently of the
// translator's scheduling or the order of members within either module.
function selection({chains,groups}) {
  check(Array.isArray(chains) && chains.length === 2 && Array.isArray(groups) &&
    groups.length === 2 && groups.every(g => Array.isArray(g) && g.length && g.every(address)),'recipe');
  const roster = groups.flat(), selected = new Map();
  check(new Set(roster).size === roster.length && roster.length === groups[0].length+groups[1].length,
    'duplicate member');
  for (const stores of [true,false]) {
    const entries = chains.find(c => c.stores === stores)?.entries;
    check(Array.isArray(entries) && entries.length === 3 && entries[0] >= 0x80000000 &&
      entries[0]+24 <= 0x81800000,'direction');
    for (const [i,entry] of entries.entries()) {
      check(entry === entries[0]+4*i && roster.includes(entry),'owner');
      selected.set(entry,{entry,stores,index:i,end:entry+(i === 2 ? 16 : 4)});
    }
  }
  const list = [...selected.values()];
  check(list.length === 6 && Math.abs(list[0].entry-list[3].entry) >= 24,'overlap');
  return selected;
}

// Independently verify the exact guest words even for the separate
// control, where no cross-owner compiler invocation is allowed.
function source({entry,index,stores},words,packet) {
  const tail = index === 2;
  check(packet && packet[7] === 1 && packet[9] === entry+4*words.length &&
    packet[10] === words.length && packet[11] === (tail ? 4 : 0) &&
    packet[12] === words.length,'block');
  for (const [i,word] of words.entries()) {
    const at = 13+12*i, reg = 27+index+i, branch = reg === 32;
    const op = branch ? 0x4e800020 :
      ((stores ? 36 : 32)<<26 | reg<<21 | 11<<16 | (4*(reg-32)&0xffff)) >>> 0;
    const reads = branch ? 0 : (1<<11 | (stores ? 1<<reg : 0)) >>> 0;
    const writes = branch || stores ? 0 : (1<<reg) >>> 0;
    check(word === op && packet[at+2] === 1 && packet[at+3] === (branch ? 0x942 : 0x944) &&
      packet[at+4] === 0xffffffff && packet[at+5] === reads && packet[at+6] === writes &&
      !packet[at+9] && !packet[at+10] && packet[at+11] === Number(branch),'instruction');
  }
}

export function bindRegisterRuns(core,api,module,{mode,recipe},instrumentSites) {
  const probe = runProbe(mode);
  check(registerModes.includes(mode) && (!probe || typeof instrumentSites === 'function'),'mode');
  const separate = mode === 'separate';
  const selected = selection(recipe), list = [...selected.values()];
  const groups = separate ? recipe.groups.map(g => g.slice()) : [recipe.groups.flat()];
  const roster = new Set(groups.flat()), seen = new Set();
  const counter = probe ? core._malloc(64) >>> 0 : 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && (!probe ||
    (counter && !(counter%8) && counter+64 <= buffer.byteLength)),'memory');
  const counters = probe && new BigUint64Array(buffer,counter,8);
  if (probe) counters.fill(0n);
  let bases, failed = false, closed = false;
  let changed = 0, added = 0, markers = 0;

  function identity() {
    const {compilerVersion,codegenMask} = api.coreAotKeyParts(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0, heapBases = api.coreHeapBases(core);
    check(buffer === core.HEAPU8.buffer && core._DolphinWeb_AotRamReady() &&
      compilerVersion === 0x72c00025 && codegenMask === 0x48270000 && layout === 0x225b3795 &&
      Array.isArray(heapBases) && heapBases.length === 2 && heapBases.every(address),'identity');
    if (!bases) {
      const at = core._malloc(16) >>> 0;
      check(address(at),'layout');
      try {
        core._DolphinWeb_JitStateLayout(at);
        check(same([0,4,752,1],new Uint32Array(buffer,at,4)),'state');
      } finally {
        core._free(at);
      }
      bases = heapBases.slice();
    }
    check(same(bases,heapBases),'heap');
    return {compilerVersion,codegenMask,layout,heapBases};
  }
  const readWords = (entry,n) => copyWords(buffer,bases[0],entry,entry+4*n);
  const host = {identity,readWords,regionHash:api.regionHash};
  const bind = fragmentBinder(host,(_original,_packet,_words,_args,resolve,live) =>
    ({...resolve(),live}));
  const compile = !separate && registerRunCompiler(module,host,usesLanes(mode));

  function capture(m,plan,result) {
    const {entry,fragment} = result;
    const part = selected.get(entry);
    if (!part) return;
    const {hash,ranges} = plan;
    check(!part.job && core === m && entry === plan.entry && fragment.entry === entry &&
      fragment.entries.length === 1 && ranges.length === 1 && same([entry,part.end],ranges[0]),'capture');
    const packet = copyPacket(core);
    identity();
    const words = readWords(entry,(part.end-entry)/4);
    source(part,words,packet);
    const job = {...result,hash,ranges,packet,words};
    const verify = bind(job,words);
    check(verify,'translation');
    part.job = job;
    part.verify = (owner,final) => {
      check(plan.entry === entry && plan.hash === hash && plan.ranges === ranges &&
        result.fragment === fragment && result.entry === entry && !result.codeChanged &&
        !result.reason && !result.oversize && !result.resume && !result.budgetRefused &&
        !result.continuations?.length,'stale plan');
      return verify(owner,final);
    };
  }

  function apply(run,output) {
    const candidate = compile(run.map(p => p.job),run.map(p => p.final),run.map(p => p.owner));
    check(candidate?.edits.length === 2 && candidate.fragments[2] === run[2].final,'emission');
    for (const [i,{pc,start,hot,fallback}] of candidate.edits.entries()) {
      const part = run[i], f = candidate.fragments[i], growth = f.code.length-part.final.code.length;
      check(pc === part.entry && start < hot && hot < fallback && growth === fallback-start,'prefix');
      part.emission = [pc,start,hot,fallback,Array.from(placedSnapshot(f))];
      if (mode === 'joint') continue;
      let out = f;
      if (probe) {
        const address = counter+(part.stores ? 0 : 32)+16*i;
        out = instrumentSites({...f,sites:[{offset:hot,address},{offset:fallback,address:address+8}]});
        check(out.code.length > f.code.length,'markers');
        markers += out.code.length-f.code.length;
      }
      output[part.at] = out;
      added += growth;
      ++changed;
    }
  }

  function lower(claimed,lowered) {
    check(Array.isArray(claimed) && Array.isArray(lowered) && claimed.length === lowered.length,'batch');
    const first = claimed.find(f => roster.has(f.entry));
    if (!first) return lowered;
    const group = groups.find(g => g.includes(first.entry));
    check(!seen.has(group) && same(group,claimed.map(f => f.entry)) &&
      same(group,lowered.map(f => f.entry)) && claimed.every((f,i) =>
        f.entries === lowered[i].entries && f.heapBases === lowered[i].heapBases &&
        f.layout === lowered[i].layout && !lowered[i].cold &&
        f.entries.every(pc => pc === f.entry || !selected.has(pc))),'group');
    seen.add(group);
    const parts = list.filter(p => group.includes(p.entry));
    for (const p of parts) {
      const at = group.indexOf(p.entry), owner = claimed[at], final = lowered[at];
      const checked = p.verify?.(owner,final);
      check(checked && checked.current(),'claim');
      p.source = [p.entry,Array.from(p.job.packet),Array.from(placedSnapshot(owner)),
        Array.from(placedSnapshot(final))];
      Object.assign(p,{at,owner,final,checked});
    }
    const output = lowered.slice();
    if (!separate) {
      apply(list.slice(0,3),output);
      apply(list.slice(3),output);
    }
    check(parts.every(p => p.checked.current() && p.checked.live()),'stale input');
    return output;
  }

  // The optimizer can continue after a unit fails. Latch that error so
  // no incomplete study can acquire a valid receipt.
  const checked = fn => (...args) => {
    check(!closed && !failed,'state');
    try { return fn(...args); }
    catch (err) { failed = true; throw err; }
  };
  function snapshot() {
    check(!failed && buffer === core.HEAPU8.buffer,'counter session');
    return Array.from({length:8},(_,i) => {
      const n = probe ? Number(Atomics.load(counters,i)) : 0;
      check(Number.isSafeInteger(n),'counter');
      return n;
    });
  }
  async function report() {
    closed = true;
    check(!failed && seen.size === groups.length && list.every(p => p.source) &&
      changed === (separate || mode === 'joint' ? 0 : 4),'coverage');
    const source = await digest(list.map(p => p.source));
    const emission = separate ? null : await digest(list.filter(p => p.index < 2).map(p => p.emission));
    return {mode,source,emission,changed,added,markers};
  }
  return {capture:checked(capture),lower:checked(lower),snapshot,report};
}
