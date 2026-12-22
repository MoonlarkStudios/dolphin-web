// SPDX-License-Identifier: GPL-2.0-or-later
// Local replay only. Move both complete translation units before hashing
// or assembly. The core owns both ranges and their invalidation lifetime.
import {fragmentBinder, transfer} from './expressions.js';
import {branchCheck, checkBranchRecipe} from './branch-check.js';
import {callRegionBinder} from './call-region.js';

const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export async function hash(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const result = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(result), n => n.toString(16).padStart(2,'0')).join('');
}

function validate({recipe, owners, edges}, attach, parent) {
  const invalid = () => { throw Error('Invalid call recipe'); };
  if (!digest(recipe) || !Array.isArray(owners) || owners.length < 2 || owners.length > 5) invalid();
  const held = new Set();
  for (const {entry, entries, lengths, digest:source} of owners) {
    if (!Number.isInteger(entry) || entry % 4 || entry < 0x80000000 || entry >= 0x81800000 ||
        !Array.isArray(entries) || entries.length > 64 || entries[0] !== entry ||
        !Array.isArray(lengths) || lengths.length !== entries.length || !digest(source)) invalid();
    let total = 0;
    for (const [i,pc] of entries.entries()) {
      const n = lengths[i];
      if (held.has(pc) || !Number.isInteger(pc) || pc % 4 || pc < entry ||
          !Number.isInteger(n) || n < 1 || pc+4*n > entry+1024) invalid();
      total += n;
      held.add(pc);
    }
    if (total > 256) invalid();
  }
  if (parent) {
    if (owners.length !== 3 || edges?.length !== 1) invalid();
    checkBranchRecipe({owners:owners.slice(0,2),edges});
    const [{block,originalLocal}] = edges;
    const [{entries,lengths}] = owners;
    if (originalLocal || entries.indexOf(entries[block]+4*lengths[block]) <= block) invalid();
    // The inner two owners must independently satisfy the call recipe.
    return validate({recipe,owners:owners.slice(1)});
  }
  if (attach) {
    checkBranchRecipe({owners,edges});
    const [caller,leaf] = owners;
    if (owners.length !== 2 || leaf.lengths.length !== 1 || leaf.lengths[0] !== 1 ||
        edges.some(({block,originalLocal}) => originalLocal ||
          caller.entries.indexOf(caller.entries[block] + 4*caller.lengths[block]) <= block)) invalid();
    return;
  }
  if (edges !== undefined) return checkBranchRecipe({owners,edges});
  if (owners.length !== 2 || owners.some(({entry,entries,lengths},i) =>
    lengths.length !== 2 || lengths[0] < 2 || lengths[0] > 16 || (i && lengths[0] !== 4) ||
    lengths[1] !== (i ? 2 : 4) || entries[1] !== entry + 4*lengths[0])) invalid();
}

// Retain the original relative order of all unrelated functions. Reject
// partial groups, overlapping sources, cross-image or duplicate matches.
export function groupPlan(config, grouped, singletons = false, attach = false, parent, placed = false) {
  if (typeof placed !== 'boolean' || (placed && (!grouped || (!attach && !parent?.triple))))
    throw Error('Invalid fixed placement');
  if ((grouped || attach) && singletons) throw Error('Conflicting placements');
  if (parent && (attach || singletons || typeof parent.triple !== 'boolean' || (parent.triple && !grouped)))
    throw Error('Conflicting parent placement');
  validate(config, attach, parent);
  return membership(config,grouped,singletons,attach,parent,placed);
}

// The recorded plan already determines the unit. Never move a neighbor
// to make the selected pair fit.
export function pairedCallPlan(config) {
  validate(config,false);
  const {owners,edges} = config;
  if (owners.length !== 2 || edges?.length !== 1 || edges[0].caller !== 0 ||
      owners[0].lengths[edges[0].block] !== 4 || owners[1].entries.length !== 1 ||
      ![13,51].includes(owners[1].lengths[0])) throw Error('Invalid paired call plan');
  return membership(config,true,false,false,undefined,true);
}

function membership(config,grouped,singletons,attach,parent,placed) {
  const {owners, recipe} = config;
  const inventory = [];
  let selectedMembers, order;
  function group(m, groups) {
    const seen = new Set(), indices = new Map();
    for (const unit of groups) for (const index of unit) {
      const f = m.functions[index];
      if (!f || seen.has(index)) throw Error('Invalid call plan member');
      seen.add(index);
      inventory.push([m.id, f.entry, f.hash, f.sha256, f.ranges, f.extraEntries ?? []]);
      const owner = owners.find(o => o.entry === f.entry);
      if (!owner) continue;
      const [start,end] = f.ranges[0] ?? [];
      if (indices.has(f.entry) || f.ranges.length !== 1 || start !== f.entry ||
          !Number.isInteger(end) || end % 4 || end > start+1024 ||
          owner.entries.some((pc,i) => end < pc+4*owner.lengths[i]) ||
          !/^[0-9a-f]{16}$/.test(f.hash) || !digest(f.sha256))
        throw Error('Invalid call plan source');
      indices.set(f.entry,index);
    }
    if (!indices.size) return;
    if (selectedMembers || indices.size !== owners.length) throw Error('Non-unique call plan');
    const selected = owners.map(o => indices.get(o.entry));
    selectedMembers = selected.map(i => m.functions[i]).sort((a,b) => a.entry-b.entry);
    if (selectedMembers.some((f,i) => i && f.entry < selectedMembers[i-1].ranges[0][1]))
      throw Error('Overlapping call ranges');
    if (placed) {
      // The placement policy already chose the unit, including its peers.
      // The optimizer translates primary owners in that same member order.
      const unit = groups.find(g => g.includes(selected[0]));
      order = unit.filter(i => selected.includes(i)).map(i => m.functions[i].entry);
      if (order.length !== owners.length) throw Error('Split placement owners');
      return;
    }
    if (attach) {
      // Hold the caller and all neighbors in place. The same original
      // groups must also be eligible in the unmodified placement arm.
      const [caller, leaf] = selected.map(i => groups.find(g => g.includes(i)));
      if (caller === leaf || leaf.length < 2) throw Error('Invalid leaf placement');
      if (grouped) {
        leaf.splice(leaf.indexOf(selected[1]), 1);
        caller.push(selected[1]);
      }
      return;
    }
    if (parent && new Set(selected.map(i => groups.find(g => g.includes(i)))).size !== 3)
      throw Error('Expected three original modules');
    if (!grouped && !singletons) return;
    const moved = parent && !parent.triple ? selected.slice(1) : selected;
    const kept = groups.map(g => g.filter(i => !moved.includes(i))).filter(g => g.length);
    const units = singletons ? moved.map(i => [i]) : [moved];
    groups.splice(0,groups.length,...kept,...units);
  }
  return {group,
    confirm(original, lowered) {
      if (!placed) {
        if (original !== lowered) throw Error('Unexpected lowering');
        return;
      }
      if (!Array.isArray(lowered) || lowered.length !== original.length)
        throw Error('Incomplete placement group');
      let count = 0;
      for (const [i,f] of original.entries()) {
        const out = lowered[i];
        if (out.entry !== f.entry || out.entries !== f.entries || out.layout !== f.layout ||
            out.heapBases !== f.heapBases || out.cold) throw Error('Changed placement ownership');
        if (owners.some(o => o.entry === f.entry) && f.entry !== order?.[count++])
          throw Error('Unexpected placement order');
      }
      if (count && count !== owners.length) throw Error('Incomplete placement owners');
    },
    member(entry) { return selectedMembers?.find(f => f.entry === entry); },
    async report() {
      if (!selectedMembers || (placed && order?.length !== owners.length)) throw Error('Missing call plan');
      return {recipe, grouped, ...(placed && {placed}), ...(singletons && {singletons}), inventory:await hash(inventory)};
    }
  };
}

const same = (bytes,other) => bytes.length === other.length && bytes.every((b,i) => b === other[i]);

export {finalOwner} from './expressions.js';

// Only for the checked batch. Repeat loops and new dispatch tables can
// make a whole-fragment rescan refuse. In that case follow the unique
// signed budget hint, never a byte search. Require the original charge,
// forward continuation test, loop branch and block delimiter verbatim.
export function placedSite(census, original, final, pc, at, observed) {
  const scan = transfer(census,'census','sites','transfer_ranges_v1',1,(buffer,ptr,pairs) => {
    if (ptr % 4 || pairs % 8 || pairs > 512) throw Error('Invalid placement sites');
    return new Uint32Array(buffer,ptr,2*pairs).slice();
  });
  const rows = scan(original.code,original.code.length);
  let index;
  for (let i = 0; i < (rows?.length ?? 0); i += 16) if (rows[i+1] === pc) {
    if (index !== undefined) throw Error('Duplicate placement site');
    index = i;
  }
  if (index === undefined || rows[index+3] !== 2 || rows[index+4] !== at || rows[index+15] !== at+2)
    throw Error('Unverified placement site');
  const begin = rows[index+13], budget = rows[index+2], end = at+2;
  const hint = original.relocs.findIndex(r => r.offset === budget);
  if (begin < rows[index] || begin >= budget || budget >= at || original.code[budget] !== 13 ||
      original.code[end] !== 11 || original.relocs[hint]?.kind !== 'hint' ||
      original.relocs[hint].likely !== false) throw Error('Missing placement budget');
  const delta = final.relocs[hint].offset-budget;
  const inside = n => n >= begin && n <= end;
  if (begin+delta < 56 || (observed !== null && observed !== at+delta) ||
      !same(original.code.subarray(begin,end+1),final.code.subarray(begin+delta,end+delta+1)) ||
      original.relocs.some((r,i) => {
        const to = final.relocs[i].offset-delta;
        return i !== hint && (r.offset === budget || to === budget ||
          ((inside(r.offset) || inside(to)) && r.offset !== to));
      })) throw Error('Changed placement exit');
  return at+delta;
}

// C++ placement control only. An unresolved jump uses the assembler's
// existing exit stub. The actual target remains in state.pc. This edits
// one padded index per function and leaves the public dispatch map intact.
export function throughChain(fragments) {
  if (fragments.length !== 2 || fragments.some(f => f.entries.includes(0)))
    throw Error('Invalid chained unit');
  return fragments.map(f => {
    const dispatch = f.relocs.filter(r => r.kind === 'dispatch');
    if (dispatch.length !== 1 || f.code[dispatch[0].offset-1] !== 18)
      throw Error('Unverified chain relocation');
    const relocs = f.relocs.map(r => r === dispatch[0] ?
      {kind:'jump', offset:r.offset, targetPc:0} : r);
    return {...f, relocs};
  });
}

export function callCompiler(census, worker, host, config, pass, control) {
  const branches = pass.startsWith('branch');
  const singletons = pass === 'callSolo' || pass === 'branchSolo', through = pass === 'callThrough';
  const grouped = pass !== 'callOriginal' && pass !== 'branchOriginal' && !singletons;
  if (branches !== (config.edges !== undefined) || (branches && !control))
    throw Error('Mismatched placement recipe');
  if ((through || !grouped) && !control) throw Error('Expected C++ placement control');
  const plan = groupPlan(config, grouped, singletons);
  const routing = branches && branchCheck(config,grouped,singletons);
  let redirects = 0;
  const {owners} = config;
  const targets = new Set(owners.flatMap(o => o.entries));
  const observed = new Map();
  const check = fragmentBinder({...host, source:true}, (fragment,packet,words) =>
    ({fragment,packet,words}));
  const compile = !control && callRegionBinder(census,worker,pass === 'callReuse' ? 2 : Number(pass === 'callLive'));
  let replacement;

  function prepare(fragments, primary, chain) {
    if (replacement) throw Error('Unconsumed call replacement');
    const jobs = [];
    for (const f of fragments) {
      if (!f.entries.some(pc => targets.has(pc))) continue;
      const index = owners.findIndex(o => o.entry === f.entry);
      const job = primary.get(f.code);
      const member = plan.member(f.entry);
      if (!member || index < 0 || observed.has(index) || !job?.compile ||
          job.hash !== member.hash || job.end !== member.ranges[0][1] ||
          f.entries.length !== owners[index].entries.length || f.entries.some((pc,i) => pc !== owners[index].entries[i]))
        throw Error('Changed call ownership');
      const data = job.compile(f);
      if (!data || data.packet[12] !== owners[index].lengths[0])
        throw Error('Unbound call source');
      const ops = [];
      let at = 8;
      for (const [i,n] of owners[index].lengths.entries()) {
        if (data.packet[at] !== f.entries[i] || data.packet[at+4] !== n)
          throw Error('Changed call block lengths');
        at += 5;
        for (let j = 0; j < n; ++j, at += 12) ops.push([data.packet[at],data.packet[at+1]]);
      }
      const words = data.words.subarray(0,ops.length);
      observed.set(index,ops);
      jobs.push({f,job,words,packet:data.packet,fragment:data.fragment,index});
    }
    if (!jobs.length) return;
    if (branches && !chain) throw Error('Expected chained placement');
    if (singletons && (jobs.length !== 1 || fragments.length !== 1))
      throw Error('Invalid singleton unit');
    if (!grouped) return;
    if (jobs.length !== owners.length || fragments.length !== owners.length ||
        jobs.some((job,i) => job.index !== i))
      throw Error('Incomplete call unit');
    if (through) {
      if (!chain || redirects) throw Error('Expected a single chained call unit');
      const rewritten = throughChain(fragments);
      redirects = rewritten.length;
      return rewritten;
    }
    if (control) return;
    const result = compile(jobs.map(j => j.fragment), jobs.map(j => j.words), jobs.map(j => j.packet));
    if (!result || !jobs.every(({f,job}) => job.compile(f)))
      throw Error('Refused call region');
    replacement = result;
  }

  return {
    group:plan.group, prepare, ...(routing && {resolved:routing.resolved}),
    bind(result, words) { return plan.member(result.entry) ? check(result, words) : null; },
    take(f) {
      if (f.entry !== owners[0].entry) return null;
      const result = replacement;
      replacement = null;
      return result;
    },
    async report() {
      if (replacement || observed.size !== owners.length) throw Error('Missing call unit');
      for (const [i,ops] of observed)
        if (await hash(ops) !== owners[i].digest) throw Error('Changed call source');
      if (through && redirects !== 2) throw Error('Incomplete chained control');
      return {...await plan.report(), ...(through && {redirects}),
        ...(routing && routing.report(observed.get(0)))};
    }
  };
}
