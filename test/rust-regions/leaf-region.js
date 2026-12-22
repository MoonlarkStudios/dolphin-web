// SPDX-License-Identifier: GPL-2.0-or-later
// Private diagnostic. Both owners remain independently callable and the
// original indirect transfer is still present on every failed guard.
import {finalOwner, groupPlan, hash, placedSite} from './call-groups.js';
import {fragmentBinder, transfer} from './expressions.js';

const match = (code, at, bytes) => bytes.every((v,i) => code[at+i] === v);
const so = [32,0,45,0,245,5,65,2,113];
const frame = [...so,4,64,65,1,15,11,32,0,40,2,0,33,56,32,0,40,2,0,33,57,32,0,40,2,240,5,33,58];

// Ordered ANA1 occurrences include repeated suffixes. The binder also
// authenticates the complete live range, including any untranslated tail.
function inspect({fragment, packet}, owner, selected) {
  const {entries, layout, code, relocs} = fragment;
  const mask = layout === 0x225b3795 ? 0x48270000 : layout === 0x9ad4b883 ? 0xc8270000 : null;
  // The final padded return_call belongs to the module dispatcher.
  // After its immediate the pinned body closes $L and $X, flushes the
  // frame and returns zero. A standalone blr has no other link sites.
  const dispatch = relocs.filter(r => r.kind === 'dispatch');
  if (packet[3] !== mask || !match(code,19,frame) ||
      dispatch.length !== 1 || dispatch[0].offset !== code.length-32 ||
      !match(code,code.length-35,[32,0,18,128,128,128,128,0,11,11]) ||
      (!selected && relocs.some(r => r.kind !== 'dispatch' && r.kind !== 'hint')) ||
      entries.length !== owner.entries.length || !match(entries,0,owner.entries))
    throw Error('Changed leaf frame or ownership');
  const ops = [];
  let at = 8;
  for (const [i,n] of owner.lengths.entries()) {
    const end = entries[i] + 4*n;
    if (packet[at] !== entries[i] || packet[at+4] !== n) throw Error('Changed leaf block');
    if (!selected || selected.has(i)) {
      const last = at + 5 + 12*(n-1);
      const op = packet[last+1];
      const valid = selected ? (op === 0x4e800421 || op === 0x4e800021) && !(packet[at+3] & ~8) :
        op === 0x4e800020 && packet[at+3] === 4 && packet[at+2] === 1;
      if (!valid || packet[at+1] !== end || !match(packet,last+2,[1,0x942,0xffffffff]))
        throw Error('Unexpected leaf transfer');
    }
    at += 5;
    for (let j = 0; j < n; ++j, at += 12) ops.push([packet[at],packet[at+1]]);
  }
  return ops;
}

function receive(buffer, ptr, pairs) {
  if (ptr % 4 || pairs <= 3 || pairs > 35) throw Error('Invalid leaf result');
  const [start, length, ...markers] = new Uint32Array(buffer,ptr,6);
  const packed = new Uint8Array(buffer,ptr+24,(pairs-3)*8);
  if (!length || Math.ceil(length/8) !== pairs-3 || packed.subarray(length).some(Boolean))
    throw Error('Invalid leaf padding');
  return {start, end:start, markers, bytes:packed.slice(0,length)};
}

// All selected addresses are in MEM1, so the i32 literals take five bytes.
// Check marker boundaries and branch depths independently of the emitter.
const constant = n => [65, 128 | n & 127, 128 | n >>> 7 & 127, 128 | n >>> 14 & 127,
  128 | n >>> 21 & 127, (n >> 28) & 127];

function inline(census, emit, {fragment,final}, block, target, next) {
  const {code,entries} = fragment;
  const pc = entries[block], depth = entries.length - block;
  const edit = emit(code,code.length,pc,target,next);
  if (!edit) throw Error('Unproven leaf transfer');
  const {start, bytes, markers:[hot,nested,exhausted,flat]} = edit;
  const guard = [32,56,...constant(target),70,...so,69,113,4,64];
  const charge = [...constant(next),34,56,33,57,32,58,65,1,107,34,58,65,0,76,4,64];
  const checkDepth = [12,depth+3,11,32,0,40,2,160,145,5,4,64];
  if (start < 60 || !match(code,start-4,[65,0,33,63,12,depth,11]) ||
      hot !== guard.length || !match(bytes,0,guard) ||
      exhausted !== hot+charge.length || !match(bytes,hot,charge) ||
      nested !== exhausted+checkDepth.length || !match(bytes,exhausted,checkDepth) ||
      flat !== nested+7 || !match(bytes,nested,[65,1,33,63,12,depth+1,11]) ||
      bytes.length !== flat+3 || !match(bytes,flat,[12,entries.indexOf(next)-block,11]))
    throw Error('Invalid leaf insertion');
  if (final === fragment) return {...edit,pc};
  const moved = emit(final.code,final.code.length,pc,target,next);
  if (moved && (moved.bytes.length !== bytes.length || !match(moved.bytes,0,bytes) ||
      !match(moved.markers,0,edit.markers))) throw Error('Changed leaf insertion');
  const offset = placedSite(census,fragment,final,pc,start,moved?.start ?? null);
  return {...edit,pc,start:offset,end:offset};
}

// An insertion occupies no original bytes. Move each relocation exactly
// once, keeping its original order, including duplicate branch hints.
function insert(fragment, edits) {
  const {code,relocs} = fragment;
  const size = edits.reduce((n,e) => n + e.bytes.length,code.length);
  if (size > 262144) throw Error('Oversized leaf insertion');
  const out = new Uint8Array(size);
  let from = 0, delta = 0;
  for (const {start,bytes} of edits) {
    if (start <= from) throw Error('Unordered leaf insertions');
    out.set(code.subarray(from,start),from+delta);
    out.set(bytes,start+delta);
    delta += bytes.length;
    from = start;
  }
  out.set(code.subarray(from),from+delta);
  const moved = relocs.map(r => {
    let offset = r.offset;
    for (const {start,bytes} of edits) {
      if (r.offset < start) {
        if (r.kind !== 'hint' && r.offset+5 > start) throw Error('Split leaf relocation');
        break;
      }
      offset += bytes.length;
    }
    return {...r,offset};
  });
  return {fragment:{...fragment,code:out,relocs:moved},edits};
}

export function leafCompiler(census, worker, host, config, pass, control, {placed = false} = {}) {
  if (!['leafOriginal','leafJoint','leafInline'].includes(pass) || control !== (pass !== 'leafInline') ||
      (placed && pass === 'leafOriginal'))
    throw Error('Invalid leaf experiment');
  const grouped = pass !== 'leafOriginal';
  const plan = groupPlan(config,grouped,false,true,undefined,placed);
  const {owners,edges} = config;
  const [caller,leaf] = owners;
  const selected = new Set(edges.map(e => e.block));
  const targets = new Set(owners.flatMap(o => o.entries));
  const observed = new Map();
  const check = fragmentBinder({...host,source:true}, (fragment,packet,words,[,version]) =>
    version === 0x72c00025 ? {fragment,packet} : null);
  const scan = transfer(census,'census','sites','return_leaf_v1',1,(buffer,ptr,pairs) => {
    if (pairs !== 1 || ptr % 4) throw Error('Invalid leaf slots');
    return new Uint32Array(buffer,ptr,2).slice();
  });
  const emit = !control && transfer(census,'census','sites','return_inline_v1',4,receive);
  let pending;

  function prepare(fragments, primary, chain, lowered = fragments) {
    if (pending) throw Error('Unconsumed leaf insertion');
    plan.confirm(fragments,lowered);
    const jobs = [];
    for (const [index,f] of fragments.entries()) {
      if (!targets.has(f.entry) && !f.entries.some(pc => targets.has(pc))) continue;
      const i = owners.findIndex(o => o.entry === f.entry);
      const member = plan.member(f.entry);
      const job = primary.get(f.code);
      if (!chain || !member || i < 0 || observed.has(i) || !job?.compile ||
          job.entry !== f.entry || job.hash !== member.hash || job.end !== member.ranges[0][1])
        throw Error('Changed leaf owner');
      const data = job.compile(f);
      if (!data) throw Error('Unbound leaf source');
      observed.set(i,inspect(data,owners[i],i ? null : selected));
      const {final,current} = finalOwner(f,data.fragment,lowered[index]);
      if (i) for (const {code} of new Set([data.fragment,final]))
        if (!match(scan(code,code.length) ?? [],0,[leaf.entry,1])) throw Error('Unproven leaf');
      jobs[i] = {f,job,fragment:data.fragment,final,current};
    }
    if (!jobs.length) return;
    if (grouped !== !!(jobs[0] && jobs[1])) throw Error('Incorrect leaf placement');
    if (!grouped) return;
    const [a,b] = jobs;
    if (a.fragment.layout !== b.fragment.layout || !match(a.fragment.heapBases,0,b.fragment.heapBases))
      throw Error('Inconsistent leaf session');
    if (control) return;
    const edits = [...selected].sort((x,y) => x-y).map(i => inline(census,emit,a,i,
      leaf.entry,caller.entries[i]+4*caller.lengths[i]));
    pending = {jobs,result:insert(a.final,edits)};
  }

  return {
    group:plan.group, prepare,
    bind(result, words) { return plan.member(result.entry) ? check(result,words) : null; },
    take(f) {
      if (!pending || f.entry !== caller.entry) return null;
      const {jobs,result} = pending;
      if (jobs[0].f !== f || !jobs.every(({job,f,current}) => current() && job.compile(f)))
        throw Error('Changed leaf insertion owner');
      pending = null;
      return result;
    },
    async report() {
      if (pending || observed.size !== 2) throw Error('Missing leaf owner');
      for (const [i,ops] of observed)
        if (await hash(ops) !== owners[i].digest) throw Error('Changed leaf source');
      return {...await plan.report(),edges:edges.length,local:grouped ? edges.length : 0};
    }
  };
}
