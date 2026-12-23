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

// Freeze the values used by both the route and the assembler. Only the
// source is an aligned entry. Each prediction is a raw observed u32 PC.
export function dispatchRecipe(mode,recipe,selection = 'all') {
  check(modes.includes(mode) && (selection === 'all' ||
    (mode === 'timing' && ['single','double'].includes(selection))),'selection');
  check(Array.isArray(recipe) && recipe.length <= 65536 && (mode !== 'train' || !recipe.length),'recipe');
  const copy = [];
  let prior = -1;
  for (const row of recipe) {
    check(Array.isArray(row) && (row.length === 2 || row.length === 3),'recipe');
    const [source,first,second] = row;
    check(u32(source) && !(source&3) && source > prior && u32(first) &&
      (row.length === 2 || (u32(second) && second !== first)),'recipe');
    copy.push(row.length === 2 ? [source,first] : [source,first,second]);
    prior = source;
  }
  return copy;
}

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

export function bindDispatch(core,mode,compiler,recipe = [],selection = 'all') {
  const memory = core.HEAPU8.buffer;
  check(memory instanceof SharedArrayBuffer &&
    WebAssembly.Module.imports(compiler).length === 0,'binding');
  const predictions = dispatchRecipe(mode,recipe,selection);
  const {exports:rust} = new WebAssembly.Instance(compiler);
  const requested = new Map(predictions.map(([source,...pcs]) => [source,pcs]));
  const targetCount = predictions.reduce((n,row) => n+row.length-1,0);
  const paired = targetCount > requested.size;
  if (paired) check(typeof rust.emit_pair === 'function','pair emitter');
  const marked = mode === 'train' || mode === 'verify';
  const records = [], roster = [], candidate = [], seen = new Set();
  const guards = {single:0,double:0}, growth = {single:0,double:0,all:0};
  const subsets = {single:[],double:[]}, installed = [];
  let sites = 0, skipped = 0, added = 0, local = 0, external = 0, current;

  function emit(which,at,pcs = [],targets = []) {
    const index = modes.indexOf(which);
    const n = pcs.length === 2 ?
      rust.emit_pair(index,0,at,pcs[0],targets[0],pcs[1],targets[1]) :
      rust.emit(index,0,at,pcs[0] ?? 0,targets[0] ?? 0);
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
    current = {first,owners,growth:0,single:0,double:0};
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
        const pcs = requested.get(f.entry);
        const targets = pcs.map(pc => owners.get(pc) ?? first-1);
        for (const target of targets) {
          if (target === first-1) ++external;
          else ++local;
        }
        // All arms compile the full candidate in module order. Filter
        // installation only after recording its uninstrumented bytes.
        const bytes = emit('timing',0,pcs,targets);
        const row = [f.entry,...targets,Array.from(bytes)];
        candidate.push(row);
        const width = pcs.length === 1 ? 'single' : 'double';
        if (paired) subsets[width].push(row);
        current[width] += framed(f.code.length+bytes.length)-framed(f.code.length);
        if (mode === 'control' || (selection !== 'all' && selection !== width)) return f;
        ++guards[width];
        prefix = marked ? emit(mode,at,pcs,targets) : bytes;
        // Verification binds the same guard as timing without including
        // a private counter pointer in the identity of the selected rows.
        if (paired) installed.push(row);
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
    // Combining subsets can change the width of the section length
    // even when neither subset does. Start all three at the original size.
    const original = length-current.growth;
    const change = delta => framed(original+delta)-framed(original);
    added += change(current.growth);
    growth.single += change(current.single);
    growth.double += change(current.double);
    growth.all += change(current.single+current.double);
    current = undefined;
  }

  async function report() {
    check(!current && sites && candidate.length === requested.size && local+external === targetCount,
      'incomplete roster');
    const sources = [], unavailable = [];
    for (const [,rows] of roster) for (const [source,,offset] of rows)
      (offset === null ? unavailable : sources).push(source);
    return {mode,...(selection !== 'all' && {selection}),modules:roster.length,sites,skipped,added,local,external,
      ...(paired && {guards:{...guards},growth:{...growth},
        subsets:{single:await digest(subsets.single),double:await digest(subsets.double)},
        installed:await digest(installed)}),
      ...(skipped > 0 && {skippedSources:await digest(unavailable.sort((a,b) => a-b))}),
      sources:await digest(sources.sort((a,b) => a-b)),
      recipe:await digest(predictions),roster:await digest(roster),candidate:await digest(candidate)};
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
