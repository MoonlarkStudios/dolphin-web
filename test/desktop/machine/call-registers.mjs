// SPDX-License-Identifier: GPL-2.0-or-later
// Offline register traffic at complete native-matched call/return paths.
// A Wasm copy is a candidate, never proof of a machine load or store.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {registerCopies} from '../../rust-regions/register-copies.js';
import {transfer} from '../../rust-regions/expressions.js';
import {readRegion,walkSites} from './fallback-census.mjs';
import {registerFlow} from './return-flow.mjs';
import {pairedKernel} from './weights.mjs';

function check(ok) {
  if (!ok) throw Error('Unverified call register evidence');
}

const has = (code,at,bytes) => bytes.every((b,i) => code[at+i] === b);
const charge = [32,57,33,56,32,58,65]; // pc = npc, downcount, i32.const
const frame = [32,0,32,56,54,2,0,32,0,32,56,54,2,4,32,0,32,58,54,2,240,5];

// Require a top-level dirty-store run immediately before the final
// charge. Conditional helper flushes must not enter the intersection.
// The direct exit also has to publish PC, NPC and remaining cycles.
// A plain return must set the returning flag and jump to the loop.
function terminal(code,ops,stores,depth) {
  let found = null;
  for (const [i,{at}] of ops.entries()) {
    if (!has(code,at,charge)) continue;
    const cycles = ops[i+3];
    if (cycles?.at !== at+6 || cycles.op !== 65 || !(cycles.arg > 0 && cycles.arg <= 4096)) continue;
    const end = cycles.end + 8;
    if (!has(code,cycles.end,[107,34,58,65,0,76,13,depth+1])) continue;
    const direct = has(code,end,frame);
    const returned = has(code,end,[65,1,33,63,12,depth]) && end+6 === ops.at(-1).at;
    if (!direct && !returned) continue;
    if (found) return null;
    const store = stores.get(at);
    // The NPC assignment ends in drop on a call and end on a blr.
    const prefix = store?.at ?? at;
    const marker = direct ? [33,57,26] : [33,57,26,11];
    if (!has(code,prefix-marker.length,marker)) continue;
    found = {mask:store?.mask ?? 0, direct, returned, end};
  }
  return found;
}

// The v1 copy ABI covers an entire bounded function. Only the first run
// of the entry and the last publication before the charge are eligible.
export function ownerCopies({imports,bodies}, index, scan) {
  const {code,hints} = bodies.get(index);
  const copies = scan(code);
  if (!copies) return null;
  const {blocks} = walkSites(code,imports,hints,{
    onTop(block,at,op,arg,end) {
      (block.ops ??= []).push({at,op,arg,end});
    },
    onDirect(block,target,tail) {
      if (block && target >= imports.length) (block.calls ??= []).push({target,tail});
    }
  });
  return blocks.map(({ops,calls = []},i) => {
    check(ops?.at(-1)?.op === 11);
    const entry = copies.get(ops[0].at);
    const loaded = entry?.load ? entry.mask : 0;
    const stores = new Map();
    for (const {at} of ops) {
      const run = copies.get(at);
      if (run && !run.load) stores.set(run.end,{at,mask:run.mask});
    }
    const exit = terminal(code,ops,stores,blocks.length-i);
    return {loaded,exit,calls,ops};
  });
}

// Keep source occurrence and entry ordinal together. A shared interior
// instruction may occur in more than one block of the same function.
function source(owner,i) {
  const start = owner.lengths.slice(0,i).reduce((a,b) => a+b,0);
  return owner.ops.slice(start,start+owner.lengths[i]).map(([,word]) => word);
}

function bits(mask) {
  let n = 0;
  for (;mask;mask &= mask-1) ++n;
  return n;
}

// When only the continuation needs FP, the branch to its label is
// conditional. The other arm clears the returning flag and redispatches.
function forward(ops,label,depth) {
  const branch = ops.at(-2);
  if (branch?.op === 12 && branch.arg === label) return true;
  const suffix = [[32,64],[69],[13,label],[65,0],[33,63],[12,depth]];
  const end = ops.slice(-7,-1);
  return end.length === 6 && suffix.every(([op,arg],i) =>
    end[i].op === op && end[i].arg === arg);
}

export function matchCopies(caller,callee,site,from,to,index) {
  const i = caller.entries.indexOf(site.pc), j = callee.entries.indexOf(site.target);
  const k = caller.entries.indexOf(site.lr);
  check(i >= 0 && j >= 0 && k >= 0);
  if (k <= i || from?.length !== caller.entries.length || to?.length !== callee.entries.length) return null;
  const head = from[i], leaf = to[j], next = from[k];
  if (!head.exit?.direct || !leaf.exit?.returned ||
      !same(head.calls,[{target:index,tail:true},{target:index,tail:false}])) return null;
  const calls = head.ops.filter(op => op.op === 16 && op.arg === index);
  if (calls.length !== 1 || calls[0].at <= head.exit.end) return null;
  if (!forward(head.ops,k-i-1,from.length-i)) return null;
  const a = source(caller,i), b = source(callee,j), c = source(caller,k);
  check(b.at(-1) === 0x4e800020 && caller.entries[i]+4*a.length === site.lr);
  if (b.some(w => w >>> 26 === 31 && (w >>> 1 & 1023) === 467 && (w >>> 11 & 1023) === 256))
    return null; // mtlr can change the route even on a plain blr.
  const flow = registerFlow(a,b,c);
  const args = head.exit.mask & leaf.loaded;
  const results = leaf.exit.mask & next.loaded;
  // A caller can retain the local only if no intervening path clobbers
  // it. Here we screen just the normal guest source, not slow exits.
  const through = ((head.loaded & ~flow.overwritten) | head.exit.mask) & flow.untouched & next.loaded;
  return {args:bits(args),results:bits(results),usedArgs:bits(args & flow.args),
    usedResults:bits(results & flow.results),restored:Number(flow.stackRestored && !!(results & 2)),
    through:bits(through),complete:flow.complete,words:[a.length,b.length,c.length]};
}

// Retain only modules tied to an exact sampled digest. Verify every
// member against the separate placement roster, including unsampled
// callees. No supplied Wasm is instantiated.
function owners(control,roster,scan) {
  const members = new Map(), anchors = new Map();
  const sampled = new Map(control.profile.bodies.map(b => [b.name,b]));
  for (const body of roster) {
    const group = body.name.slice(0,9);
    if (!members.has(group)) members.set(group,[]);
    members.get(group).push(body);
  }
  for (const b of control.profile.bodies) if (b.digest) {
    const group = b.name.slice(0,9);
    check(!anchors.has(group) || anchors.get(group) === b.digest);
    anchors.set(group,b.digest);
  }
  const modules = new Map(), cached = new Map();
  return body => {
    if (cached.has(body)) return cached.get(body);
    const group = body.name.slice(0,9), digest = anchors.get(group);
    if (!digest) return null;
    if (!modules.has(group)) {
      const bytes = readFileSync(join(control.folder,digest+'.wasm'));
      check(createHash('sha256').update(bytes).digest('hex') === digest);
      const m = readRegion(bytes), rows = members.get(group);
      check(rows.length === m.bodies.size-3);
      check(same(rows.flatMap(b => b.entries).sort((a,b) => a-b),[...m.entries]));
      const indices = new Map([...m.names].map(([index,name]) => [name,index]));
      for (const row of rows) {
        const index = indices.get(row.name);
        check(index > m.inner+1 && row.bytes === m.bodies.get(index)?.code.length);
      }
      modules.set(group,{m,indices});
    }
    const {m,indices} = modules.get(group), index = indices.get(body.name);
    // The roster covers unsampled functions, but module membership
    // alone cannot establish the order of their secondary entries.
    const sample = sampled.get(body.name);
    if (sample) check(index === sample.index && same(sample.entries,body.entries));
    else if (body.entries.length > 1) return null;
    const item = {index,blocks:ownerCopies(m,index,scan)};
    cached.set(body,item);
    return item;
  };
}

export function registerScreen() {
  const uri = new URL('../../../compiler/target/wasm32-unknown-unknown/release/examples/region_census.wasm',import.meta.url);
  const scan = registerCopies(new WebAssembly.Module(readFileSync(uri)));
  const paired = new WebAssembly.Module(readFileSync(new URL('paired_guard.wasm',uri)));
  const emit = transfer(paired,'guard','publish','paired_body_v1',2,() => true);
  let reference;
  return (control,probe,trips) => {
    const roster = probe.profile.bodies, read = owners(control,roster,scan);
    const weights = new Map(control.profile.bodies.map((b,i) =>
      [b.id,{rank:i+1,percent:100*b.ms/control.guest.thread.all.cpuMs}]));
    // Screen the public callee independently of any single caller.
    // The comparison ignores only addi/addis immediates. Compilation
    // always receives the unchanged words, including every immediate.
    const kernels = new Map();
    for (const body of control.profile.bodies) {
      if (body.entries.length !== 1 || !pairedKernel(body.ops)) continue;
      const words = Uint32Array.from(body.ops,([,word]) => word);
      check(body.ops.every(([pc],i) => pc === body.entry+4*i));
      if (!emit(words,words.length,body.entry)) continue;
      reference ??= words;
      const different = words.filter((w,i) => w !== reference[i]).length;
      const sameForm = words.every((w,i) => w === reference[i] ||
        ([14,15].includes(w >>> 26) && w >>> 16 === reference[i] >>> 16));
      kernels.set(body.id,{...weights.get(body.id),different,sameForm});
    }
    const local = trips.filter(({site:s}) => s.local && s.resumed > s.redispatched);
    const stable = local.filter(({site:s}) => s.invoked === s.resumed+s.propagated+s.mismatched &&
      s.resumed-s.redispatched >= s.invoked*0.99);
    const retained = [], linked = [];
    for (const r of stable) {
      const a = roster[r.from], b = roster[r.to];
      const from = read(a), to = read(b);
      if (!from || !to) continue;
      retained.push(r);
      const matches = matchCopies(a,b,r.site,from.blocks,to.blocks,to.index);
      if (!matches) continue;
      linked.push({...r,...matches,kernel:kernels.has(r.to)});
    }
    function group(rows) {
      const ids = new Set(rows.flatMap(r => [r.from,r.to]));
      const percent = [...ids].reduce((n,id) => n+(weights.get(id)?.percent ?? 0),0);
      const sum = fn => rows.reduce((n,r) => n+fn(r),0);
      return {sites:rows.length,percent,invoked:sum(r => r.site.invoked),
        resumes:sum(r => r.site.resumed-r.site.redispatched)};
    }
    const matches = linked.filter(r => r.args || r.results);
    const used = matches.filter(r => r.usedArgs || r.usedResults);
    const leaders = linked.filter(r => r.usedArgs || r.usedResults || r.through)
      .map(({from,to,site,returns,length,...row}) => ({...row,
      caller:weights.get(from) ?? null,callee:weights.get(to) ?? null,
      resumes:site.resumed-site.redispatched})).sort((a,b) => b.resumes-a.resumes);
    return {local:group(local),stable:group(stable),retained:group(retained),linked:group(linked),
      matches:group(matches),args:group(used.filter(r => r.usedArgs)),
      results:group(used.filter(r => r.usedResults)),used:group(used),
      complete:group(used.filter(r => r.complete)),through:group(linked.filter(r => r.through)),
      kernel:group(used.filter(r => r.kernel)),publicKernels:[...kernels.values()],leaders};
  };
}
