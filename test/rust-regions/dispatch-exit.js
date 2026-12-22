// SPDX-License-Identifier: GPL-2.0-or-later
// Private pre-assembly experiment. Never persist a module with probe pointers.
// Only the final dispatch relocation moves. All original hints, earlier calls,
// branch depths, table slots, entry claims and heap relocations are unchanged.
import {dispatch} from './fallback-layout.js';

const check = (ok,why) => { if (!ok) throw Error('Invalid dispatch exit '+why); };
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const words = 6;
const modes = ['train','verify','timing','control'];
const compare = ([a],[b]) => a-b;
const framed = n => n+Math.max(1,Math.ceil((32-Math.clz32(n))/7));

async function digest(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const hash = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('');
}

// Emulation is still live during the scan. Each visit starts with a
// monotonically increasing counter and ends by incrementing one outcome.
// An unfinished visit can already have changed a key. Only accept a stable
// row whose outcomes add up, before a second read of the visit counter.
export function readDispatch(load) {
  const visits = load(0);
  // The first count for a slot is published after its key. Read that
  // count first so even a visit already in flight cannot give a stale PC.
  const count1 = load(2), count2 = load(4), other = load(5), pc1 = load(1), pc2 = load(3);
  if (visits === count1+count2+other && visits === load(0))
    return [visits,pc1,count1,pc2,count2,other];
}

export function dispatchDifference(before,after) {
  check(before.length === after.length,'counter roster');
  return after.map(([entry,n,a,x,b,y,z],i) => {
    const [prior,total,c,h,d,k,w] = before[i];
    check(prior === entry && (!h || a === c) && (!k || b === d) &&
      n >= total && x >= h && y >= k && z >= w && n-total === x-h+y-k+z-w,'counter delta');
    return [entry,n-total,a,x-h,b,y-k,z-w];
  });
}

function insert(f,site,prefix) {
  const at = site.offset-3;
  const code = new Uint8Array(f.code.length+prefix.length);
  code.set(f.code.subarray(0,at));
  code.set(prefix,at);
  code.set(f.code.subarray(at),at+prefix.length);
  const relocs = f.relocs.map(r => r === site ? {...r,offset:r.offset+prefix.length} : r);
  return {...f,code,relocs};
}

// Duplicate the pinned assembler's *final* index calculation independently.
// An absent PC must reach the existing stub even if a different module owns
// the PC. With chaining off the internal dispatcher returns zero on a miss,
// just like the unchained stub. No table or global index is a local target.
function claimed(fragments,helpers,chain) {
  const imports = new Set();
  for (const f of fragments) for (const r of f.relocs) if (r.kind === 'import') {
    check(helpers?.[r.name],'helper');
    imports.add(r.name);
  }
  const first = imports.size+Number(chain)+3;
  const owners = new Map();
  for (const [index,f] of fragments.entries()) {
    const entries = f.entries?.length ? f.entries : [f.entry];
    check(entries.includes(f.entry),'primary');
    for (const pc of entries) {
      check(u32(pc) && !(pc&3) && !owners.has(pc),'claim');
      owners.set(pc,first+index);
    }
  }
  return {first,owners};
}

export function bindDispatch(core,mode,compiler,recipe = []) {
  const memory = core.HEAPU8.buffer;
  check(memory instanceof SharedArrayBuffer && modes.includes(mode) &&
    WebAssembly.Module.imports(compiler).length === 0,'binding');
  check(Array.isArray(recipe) && recipe.length <= 65536 && (mode !== 'train' || !recipe.length) &&
    recipe.every((pair,i) => Array.isArray(pair) && pair.length === 2 && pair.every(u32) &&
      !(pair[0]&3) && (!i || pair[0] > recipe[i-1][0])),'recipe');
  const {exports:rust} = new WebAssembly.Instance(compiler);
  const requested = new Map(recipe);
  const marked = mode === 'train' || mode === 'verify';
  const records = [], roster = [], candidate = [], seen = new Set();
  let sites = 0, skipped = 0, added = 0, local = 0, external = 0, current;

  function emit(which,at,pc = 0,target = 0) {
    const n = rust.emit(modes.indexOf(which),0,at,pc,target);
    check(n > 0 && n <= 160,'emission');
    return new Uint8Array(rust.memory.buffer,rust.output_ptr(),n).slice();
  }

  function patch(fragments,{helpers,pcOffset,chain = false}) {
    check(pcOffset === 0 && typeof chain === 'boolean' && fragments.length > 0,'layout');
    const {first,owners} = claimed(fragments,helpers,chain);
    const eligible = fragments.map(dispatch);
    const n = fragments.filter((f,i) => eligible[i] &&
      (mode === 'train' || requested.has(f.entry))).length;
    const size = n*words*8;
    const base = marked && size ? core._malloc(size) >>> 0 : 0;
    let offset = 0;
    if (marked && size) {
      check(base && !(base%8) && base+size <= memory.byteLength,'counter allocation');
      new BigUint64Array(memory,base,n*words).fill(0n);
    }
    current = {first,owners,growth:0};
    const rows = [];
    roster.push([first,rows]);
    return fragments.map((f,i) => {
      const site = eligible[i];
      check(!seen.has(f.entry),'duplicate source');
      seen.add(f.entry);
      rows.push([f.entry,f.entries,site?.offset ?? null]);
      if (!site) {
        ++skipped;
        check(!requested.has(f.entry),'unavailable source');
        return f;
      }
      ++sites;
      if (mode !== 'train' && !requested.has(f.entry)) return f;
      const at = base+offset;
      if (marked) {
        records.push([f.entry,new BigUint64Array(memory,at,words)]);
        offset += words*8;
      }
      let prefix;
      if (mode === 'train') prefix = emit(mode,at);
      else {
        const pc = requested.get(f.entry);
        const target = owners.get(pc) ?? first-1;
        if (target === first-1) ++external;
        else ++local;
        const bytes = emit('timing',0,pc,target);
        candidate.push([f.entry,target,Array.from(bytes)]);
        if (mode === 'control') return f;
        prefix = marked ? emit(mode,at,pc,target) : bytes;
      }
      current.growth += framed(f.code.length+prefix.length)-framed(f.code.length);
      return insert(f,site,prefix);
    });
  }

  // Called by the audited assembler against its own index map, before
  // charging any optional store wrappers. The unchanged custom sections
  // use fixed-width absolute heap offsets and per-body hint offsets.
  function record(first,owners,length) {
    check(current && current.first === first && current.owners.size === owners.size &&
      length > current.growth,'assembler');
    for (const [pc,index] of owners) check(current.owners.get(pc) === index,'owner index');
    added += framed(length)-framed(length-current.growth);
    current = undefined;
  }

  async function report() {
    check(!current && sites && local+external === recipe.length,'incomplete roster');
    const sources = roster.flatMap(([,rows]) => rows.filter(r => r[2] !== null).map(r => r[0]));
    return {mode,modules:roster.length,sites,skipped,added,local,external,
      sources:await digest(sources.sort((a,b) => a-b)),
      recipe:await digest(recipe),roster:await digest(roster),candidate:await digest(candidate)};
  }

  function read([entry,view]) {
    const load = i => Number(Atomics.load(view,i));
    for (let i=0;i<32;++i) {
      const row = readDispatch(load);
      if (row) return [entry,...row];
    }
  }
  function snapshot() {
    check(marked,'timed snapshot');
    return records.map(record => {
      const row = read(record);
      check(row,'unstable counter');
      return row;
    }).sort(compare);
  }
  async function stableSnapshot() {
    check(marked,'timed snapshot');
    const rows = records.map(read);
    const pending = new Set();
    rows.forEach((row,i) => { if (!row) pending.add(i); });
    for (let attempt=0;attempt<64 && pending.size;++attempt) {
      await new Promise(resolve => setTimeout(resolve,4));
      for (const i of pending) if ((rows[i] = read(records[i]))) pending.delete(i);
    }
    check(!pending.size,'busy counter');
    return rows.sort(compare);
  }
  return {patch,record,report,snapshot,stableSnapshot};
}
