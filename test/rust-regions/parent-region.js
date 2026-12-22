// SPDX-License-Identifier: GPL-2.0-or-later
// Three-owner replay only. The original parent, indirect caller and
// leaf remain public. The inserted path can fall through to the original
// parent dispatch without having committed any guest state.
import {finalOwner, groupPlan, hash, placedSite} from './call-groups.js';
import {callRegionBinder} from './call-region.js';
import {fragmentBinder, installRam, transfer} from './expressions.js';

const match = (code, at, bytes) => bytes.every((v,i) => code[at+i] === v);
const literal = n => [65, 128 | n & 127, 128 | n >>> 7 & 127, 128 | n >>> 14 & 127,
  128 | n >>> 21 & 127, (n >> 28) & 127]; // signed MEM1 PC
const extra = [46,0x7f,1,0x7e]; // i32 locals 65..110, i64 local 111

function inspect({fragment,packet}, owner, block) {
  const {entries,code,relocs} = fragment;
  const dispatch = relocs.filter(r => r.kind === 'dispatch');
  if (fragment.layout !== 0x225b3795 || packet[3] !== 0x48270000 ||
      entries.length !== owner.entries.length || !match(entries,0,owner.entries) ||
      dispatch.length !== 1 || dispatch[0].offset !== code.length-32 ||
      !match(code,code.length-35,[32,0,18,128,128,128,128,0,11,11]))
    throw Error('Changed parent frame or ownership');

  // Keep repeated suffixes in ANA1 discovery order for the recipe
  // digest. The binder separately checks the whole live source range.
  const ops = [];
  let at = 8;
  for (const [i,n] of owner.lengths.entries()) {
    const start = entries[i];
    if (packet[at] !== start || packet[at+4] !== n) throw Error('Changed parent block');
    if (i === block) {
      const end = start + 4*n;
      if (packet[at+1] !== end || packet[at+3] !== 0 ||
          !match(packet,at+5+12*(n-1),[end-4,0x4e800421,1,0x942,0xffffffff]))
        throw Error('Expected an unconditional parent bctrl');
    }
    at += 5;
    for (let j = 0; j < n; ++j, at += 12) ops.push([packet[at],packet[at+1]]);
  }
  return ops;
}

// Reuse only the verified site from the one-instruction leaf proof. Its
// code is never installed. The inner call needs a separate four-block proof.
function parentSite(census, scan, fragment, final, block, target, next) {
  const {code,entries} = fragment;
  const pc = entries[block], depth = entries.length-block;
  const label = entries.indexOf(next)-block-1;
  const at = scan(code,code.length,pc,target,next);
  const tail = [13,depth+1,32,56,...literal(next),70,13,label,65,0,33,63];
  if (!at || label < 0 || !match(code,0,[9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127]) ||
      !match(code,at-tail.length,[...tail,12,depth,11]))
    throw Error('Unproven parent transfer');
  const moved = final === fragment ? at : placedSite(census,fragment,final,pc,at,
    scan(final.code,final.code.length,pc,target,next));
  return {pc,at:moved,depth,label,next};
}

function receive(buffer, ptr, length) {
  if (length <= 28 || length > 4124) throw Error('Invalid parent emission size');
  const view = new DataView(buffer,ptr,28);
  const [heap,hot,second,continuation,refusal,i32,i64] =
    Array.from({length:7}, (_,i) => view.getUint32(i*4,true));
  const bytes = new Uint8Array(buffer,ptr+28,length-28).slice();
  if (i32 !== extra[0] || i64 !== extra[2] || !match(bytes,0,[2,64]) ||
      !match(bytes,heap-1,[65,128,128,128,128,0,33,66]) || heap+7 > hot ||
      hot >= second || second >= continuation || continuation >= refusal || refusal !== bytes.length ||
      ![32,65].includes(bytes[hot]) || ![32,65].includes(bytes[second]) ||
      !match(bytes,second-3,[69,4,64]) || !match(bytes,continuation-1,[11,32,66,32,77,106,40,2,0]))
    throw Error('Invalid parent markers');
  return {bytes,heap,markers:[hot,second,continuation,refusal]};
}

function insert(fragment, site, result, caller, split) {
  const {at,pc,depth,label,next} = site;
  const {bytes,heap,markers} = result;
  const {code,relocs} = fragment;
  const enter = [32,56,...literal(caller),71,13,0,32,0,40,2,160,145,5,13,0,
    32,58,34,65,65,split+7,76,13,0,65];
  // A completed inner return can exhaust the parent budget, dispatch a
  // different PC via $D, or jump straight to its verified continuation.
  const leave = [32,78,34,56,33,57,32,65,34,58,65,0,76,13,depth+2,
    32,56,...literal(next),71,13,depth,12,label+1,11];
  const size = code.length + extra.length + bytes.length;
  if (size > 262144 || !match(bytes,heap-enter.length,enter) ||
      !match(bytes,bytes.length-leave.length,leave)) throw Error('Invalid parent body');

  const out = new Uint8Array(size);
  const start = at + extra.length;
  out.set(code.subarray(0,19));
  out[0] += 2;
  out.set(extra,19);
  out.set(code.subarray(19,at),19+extra.length);
  out.set(bytes,start);
  out.set(code.subarray(at),start+bytes.length);
  const moved = relocs.map(r => {
    if (r.offset < 19 || (r.kind !== 'hint' && r.offset < at && r.offset+5 > at))
      throw Error('Invalid parent relocation');
    return {...r,offset:r.offset+extra.length+(r.offset >= at ? bytes.length : 0)};
  });
  // Keep the emitter's zero placeholder in the edit digest. Patch only
  // the assembled copy with this session's heap, recording its new site.
  moved.push(installRam(out,start+heap,fragment.heapBases[0]));
  return {fragment:{...fragment,code:out,relocs:moved},edits:[{pc,start,end:start,bytes,markers}]};
}

// Optional post-study counters. Confirm all three outgoing branch
// destinations against the installed parent before instrumenting it.
export function parentExitSites({fragment:{code,entries},edits}, counter) {
  if (edits.length !== 1 || !Number.isSafeInteger(counter) || counter < 8 ||
      counter % 8 || counter > 0xffffffff-55) throw Error('Invalid parent exit probe');
  const [{pc,start,bytes,markers}] = edits;
  const i = entries.indexOf(pc), depth = entries.length-i;
  const end = start+bytes.length;
  const forward = code[end-2], next = entries[i+forward];
  const leave = [32,78,34,56,33,57,32,65,34,58,65,0,76,13,depth+2,
    32,56,...literal(next),71,13,depth,12,forward,11];
  if (i < 0 || !forward || !next || markers[3] !== bytes.length ||
      markers[2] >= bytes.length-leave.length || !match(code,end,[12,depth,11]) ||
      !match(code,end-leave.length,leave)) throw Error('Unverified parent exits');
  return [
    {offset:end-16,address:counter+32,edge:true}, // taken br_if $X
    {offset:end-5,address:counter+40,edge:true}, // taken br_if $D
    {offset:end-3,address:counter+48} // br to the parent continuation
  ];
}

// Compare the whole emission against the original before relocation. Only
// the enclosing frame owns PC, NPC and downcount in the deferred variant.
// LR and CTR still publish before the budget and return checks.
export function checkFrame(original, deferred) {
  const {bytes,markers,heap} = original;
  const pcs = [32,0,32,78,54,2,0,32,0,32,78,54,2,4];
  const budget = [32,0,32,65,54,2,240,5];
  const charge = bytes.length-29-budget.length;
  const pc = charge-16-pcs.length; // Two eight-byte LR and CTR stores.
  if (!deferred || heap !== deferred.heap || markers[2] >= pc ||
      !match(bytes,pc,pcs) || !match(bytes,charge,budget) ||
      !match(deferred.markers,0,markers.slice(0,3)) ||
      deferred.bytes.length !== bytes.length-22 ||
      !match(deferred.bytes,0,bytes.subarray(0,pc)) ||
      !match(deferred.bytes,pc,bytes.subarray(pc+pcs.length,charge)) ||
      !match(deferred.bytes,pc+16,bytes.subarray(charge+budget.length)))
    throw Error('Changed parent frame computation');
  return deferred;
}

export function parentCompiler(census, worker, host, config, pass, control, {placed = false} = {}) {
  const frame = pass === 'parentFrame';
  const live = pass === 'parentLive', inline = frame || pass === 'parentInline';
  const triple = pass === 'parentTriple' || inline;
  if ((!live && !triple && !['parentOriginal','parentJoint'].includes(pass)) ||
      (placed && (!triple || frame)) || control !== !(live || inline)) throw Error('Invalid parent experiment');
  const grouped = pass !== 'parentOriginal';
  const plan = groupPlan(config,grouped,false,false,{triple},placed);
  const {owners,edges:[{block}]} = config;
  const [parent,caller,leaf] = owners;
  const next = parent.entries[block] + 4*parent.lengths[block];
  const targets = new Set(owners.flatMap(o => o.entries));
  const check = fragmentBinder({...host,source:true}, (fragment,packet,words,[,version]) =>
    version === 0x72c00025 ? {fragment,packet,words} : null);
  const scan = transfer(census,'census','sites','return_inline_v1',4,(buffer,ptr,pairs) => {
    if (ptr % 4 || pairs !== 12) throw Error('Invalid parent proof');
    const records = new Uint32Array(buffer,ptr,6);
    if (!match(records,1,[66,22,56,44,63])) throw Error('Invalid parent site');
    return records[0];
  });
  const inner = callRegionBinder(census,worker,1);
  const emit = inline && transfer(worker,'region','publish','parent_region_v1',9,receive);
  const deferred = frame && transfer(worker,'region','publish','parent_frame_v1',9,receive);
  const seen = [];
  let pending, proven = false;
  function prepare(fragments, primary, chain, lowered = fragments) {
    if (pending) throw Error('Unconsumed parent replacement');
    plan.confirm(fragments,lowered);
    const selected = [];
    for (const [index,f] of fragments.entries()) {
      if (!targets.has(f.entry) && !f.entries.some(pc => targets.has(pc))) continue;
      const i = owners.findIndex(o => o.entry === f.entry);
      const job = primary.get(f.code), member = plan.member(f.entry);
      if (!chain || i < 0 || seen[i] || !member || !job?.compile || job.entry !== f.entry ||
          job.hash !== member.hash || job.end !== member.ranges[0][1] || job.end > 0x81800000)
        throw Error('Changed parent owner');
      const data = job.compile(f);
      if (!data) throw Error('Unbound parent source');
      const ops = inspect(data,owners[i],i === 0 ? block : undefined);
      const {final,current} = finalOwner(f,data.fragment,lowered[index]);
      const site = i === 0 && parentSite(census,scan,data.fragment,final,block,caller.entry,next);
      seen[i] = {f,job,ops,site,...data,final,current,words:data.words.subarray(0,ops.length)};
      selected.push(i);
    }
    if (!selected.length) return;
    const required = triple ? [0,1,2] : grouped && selected[0] !== 0 ? [1,2] : [selected[0]];
    if (selected.length !== required.length || (!placed && (!match(selected,0,required) ||
        (required.length > 1 && fragments.length !== required.length))))
      throw Error('Incorrect parent placement');

    const [p,a,b] = seen;
    if (proven || !a || !b) return;
    const pair = inner([a.fragment,b.fragment],[a.words,b.words],[a.packet,b.packet]);
    if (!pair) throw Error('Unproven inner call');
    proven = true;
    if (control) return;
    if (live) {
      pending = {owner:a.f,result:pair,jobs:[a,b]};
      return;
    }
    if (!match(p.fragment.heapBases,0,a.fragment.heapBases))
      throw Error('Inconsistent parent session');
    const {depth,label} = p.site;
    const words = Uint32Array.from([...a.words,...b.words]);
    const split = caller.lengths[0];
    const args = [words,words.length,caller.entry,leaf.entry,split,parent.entry,p.job.end,next,depth,label];
    const original = emit(...args);
    if (!original) throw Error('Refused parent insertion');
    const code = frame ? checkFrame(original,deferred(...args)) : original;
    pending = {owner:p.f,result:insert(p.final,p.site,code,caller.entry,split),jobs:seen};
  }

  return {
    group:plan.group, prepare,
    bind(result, words) { return plan.member(result.entry) ? check(result,words) : null; },
    take(f) {
      if (!pending || f.entry !== pending.owner.entry) return null;
      if (f !== pending.owner || !pending.jobs.every(({job,f,current}) => current() && job.compile(f)))
        throw Error('Stale parent replacement');
      const {result} = pending;
      pending = null;
      return result;
    },
    async report() {
      if (pending || !proven || !seen[0]) throw Error('Incomplete parent unit');
      for (const [i,{ops}] of seen.entries())
        if (await hash(ops) !== owners[i].digest) throw Error('Changed parent source');
      return {...await plan.report(),triple,edges:1,local:Number(triple)};
    }
  };
}
