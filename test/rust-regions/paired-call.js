// SPDX-License-Identifier: GPL-2.0-or-later
// Development only. Keep the published target available for all original
// entries and for refusals at the single selected, already charged call.
import {finalOwner,hash,pairedCallPlan} from './call-groups.js';
import {fragmentBinder,installRam,transfer} from './expressions.js';
import {directBody,pairedBinder} from './paired-body.js';

const match = (a,i,b) => i >= 0 && b.every((v,j) => a[i+j] === v);
const check = (ok,stage) => { if (!ok) throw Error('Invalid paired call '+stage); };
const pad = [128,128,128,128,0];
const extra = [32,0x7b,30,0x7f]; // v128 66..97 and i32 98..127.

function receive(buffer,ptr,length,words) {
  check(length > 24 && length <= 65536,'size');
  const header = new DataView(buffer,ptr,length);
  const read = i => header.getUint32(4*i,true);
  const [count,heap,hot,cold,fallback,forwarded] = [0,1,2,3,4,5].map(read);
  const start = 24+4*count;
  check(count === words.reduce((n,w) => n+Number(w>>>26 === 4),0) && start < length,'call count');
  const bytes = new Uint8Array(buffer,ptr+start,length-start).slice();
  check(match(bytes,0,[2,64]) && match(bytes,heap-1,[65,...pad,33,127]) &&
    heap+7 < cold && hot === cold+1 && match(bytes,cold,[5,11]) &&
    hot < fallback && fallback === bytes.length && bytes.at(-1) === 11,'emission');
  const imports = [];
  let previous = heap;
  for (let i = 0; i < count; ++i) {
    const at = read(6+i);
    check(at > previous+5 && at+5 < cold && match(bytes,at-1,[16,...pad]),'FP helper');
    imports.push(at);
    previous = at;
  }
  return {bytes,heap,imports,markers:[hot,cold,fallback],forwarded};
}

function source({fragment,packet},owner) {
  const {entries,layout} = fragment;
  check(layout === 0x225b3795 && packet[3] === 0x48270000 &&
    owner.entries.length === entries.length && match(entries,0,owner.entries),'layout');
  let at = 8;
  const ops = [];
  for (const [i,n] of owner.lengths.entries()) {
    check(packet[at] === entries[i] && packet[at+4] === n,'block');
    at += 5;
    for (let j = 0; j < n; ++j,at += 12) ops.push([packet[at],packet[at+1]]);
  }
  check(at === packet.length,'source length');
  return ops;
}

// A dispatcher rewrite elsewhere in the same function may prevent a
// full rescan. Anchor on its unique relocation, requiring a byte-identical
// suffix from the NPC assignment through all dirty stores and the end
// of the call. Batch lowering may remove dead reloads before that suffix.
function relocate(census,original,final,row,observed) {
  const [at,invoke,depth,label,cap,end,budget,block,mask,locals] = row;
  const ranges = transfer(census,'census','sites','transfer_ranges_v1',1,(buffer,ptr,n) => {
    check(n <= 512 && n%8 === 0 && ptr%4 === 0,'exit ranges');
    return new Uint32Array(buffer,ptr,2*n).slice();
  })(original.code,original.code.length);
  let start;
  for (let i = 0; i < (ranges?.length ?? 0); i += 16) if (ranges[i+2] === budget) {
    check(start === undefined && ranges[i] === block && ranges[i+3] === 1 &&
      ranges[i+15] === end,'call range');
    start = ranges[i+13]-3;
    for (let r = 0; r < 32; ++r) if ((mask>>>r)&1) start -= r >= 27 ? 8 : 7;
  }
  check(start >= block && start < budget && match(original.code,start,[33,57,26]),'publication');
  const find = (f,pc) => f.relocs.filter(r => r.offset === pc);
  const hints = find(original,budget);
  check(hints.length === 1 && hints[0].kind === 'hint' && !hints[0].likely,'budget');
  const delta = final.relocs[original.relocs.indexOf(hints[0])].offset-budget;
  const inside = i => i >= start && i <= end;
  check(start+delta >= 19 && end+delta < final.code.length && find(final,budget+delta).length === 1 &&
    match(final.code,start+delta,original.code.subarray(start,end+1)) &&
    original.relocs.every((r,i) => {
      const to = final.relocs[i].offset-delta;
      return (!inside(r.offset) && !inside(to)) || r.offset === to;
    }),'lowered block');
  const moved = [at+delta,invoke+delta,depth,label,cap+delta,end+delta,budget+delta,start+delta,mask,locals];
  check(!observed || (observed[7] <= moved[7] && moved.every((v,i) => i === 7 || observed[i] === v)),'relocated site');
  return moved;
}

function site(census,scan,{fragment:f,final,ops},owner,block,target) {
  const pc = f.entries[block], next = pc+16;
  const index = owner.lengths.slice(0,block).reduce((n,k) => n+k,0);
  check(ops.slice(index,index+3).every(([addr,op],i) =>
    addr === pc+4*i && [14,15].includes(op>>>26)),'argument setup');
  const [endPc,w] = ops[index+3];
  const forward = f.entries.indexOf(next);
  check(endPc === next-4 && w>>>26 === 18 && (w&3) === 1 &&
    ((endPc+((w & 0x03fffffc)<<6>>6))>>>0) === target && forward > block,'linked branch');
  const locate = ({code}) => scan(code,code.length,pc,target,next);
  let row = locate(f);
  check(row,'original slot');
  if (f !== final) row = relocate(census,f,final,row,locate(final));
  const [at,invoke,depth,label,cap,end,budget,start,mask,locals] = row;
  const {code,relocs} = final;
  const exits = relocs.filter(r => r.kind !== 'hint' && r.offset+5 > start && r.offset <= end);
  const bound = (offset,kind) => exits.some(r => r.kind === kind && r.targetPc === target && r.offset === offset);
  check([2,3].includes(locals) && code[17] === locals && code[0] === 9 &&
    start >= 19 && start < budget && budget < cap && at === cap+6 && at < invoke &&
    invoke < end && code[end] === 11 && code[budget] === 13 && code[cap-1] === 18 &&
    code[invoke-1] === 16 && depth === f.entries.length-block && label === forward-block-1 &&
    exits.length === 2 && bound(cap,'jump') && bound(invoke,'call'),'relocations');
  return {pc,next,at,depth,label,mask};
}

function integrate(f,{pc,at},out) {
  const {bytes,markers,heap,imports} = out;
  const start = at+extra.length, size = f.code.length+extra.length+bytes.length;
  check(size <= 262144,'growth');
  const code = new Uint8Array(size);
  code.set(f.code.subarray(0,19));
  code[0] += 2;
  code[17] = 3;
  code.set(extra,19);
  code.set(f.code.subarray(19,at),19+extra.length);
  code.set(bytes,start);
  code.set(f.code.subarray(at),start+bytes.length);
  const relocs = f.relocs.map(r => {
    check(r.offset >= 19 && (r.offset >= at || r.offset+(r.kind === 'hint' ? 1 : 5) <= at),'boundary');
    return {...r,offset:r.offset+extra.length+(r.offset >= at ? bytes.length : 0)};
  });
  relocs.push(installRam(code,start+heap,f.heapBases[0]));
  for (const offset of imports) relocs.push({kind:'import',name:'fp',offset:start+offset});
  return {fragment:{...f,code,relocs},edits:[{pc,start,end:start,bytes,markers}],caller:true,links:1+imports.length};
}

// The capped primary may have complete sibling fragments from the same
// source. They must survive entry claiming in order. Never compile them
// as part of the inline body or let them replace either selected owner.
export function callerSiblings(caller,end,{fragment,continuations}) {
  check(fragment.entry === caller.entry && caller.entries.length === 64 &&
    fragment.entries.length === 64 && match(fragment.entries,0,caller.entries) &&
    Array.isArray(continuations) && continuations.length > 0 && continuations.length <= 31,
    'continuation owner');
  const claimed = new Set(caller.entries);
  const siblings = continuations.map(f => {
    check(f.layout === fragment.layout && f.heapBases.length === 2 &&
      match(f.heapBases,0,fragment.heapBases) && !f.cold && f.entries[0] === f.entry &&
      f.entries.length <= 64,'continuation layout');
    for (const pc of f.entries) {
      check(Number.isInteger(pc) && !(pc%4) && pc >= caller.entry && pc < end &&
        !claimed.has(pc),'continuation range');
      claimed.add(pc);
    }
    return {...f,entries:f.entries.slice()};
  });
  return fragments => {
    const first = fragments.findIndex(f => f.code === fragment.code);
    check(first >= 0 && siblings.every((s,i) => {
      const f = fragments[first+1+i];
      return f && f.entry === s.entry && f.code === s.code && f.relocs === s.relocs &&
        f.layout === s.layout && f.heapBases === s.heapBases && f.entries.length === s.entries.length &&
        match(f.entries,0,s.entries);
    }),'continuation claim');
  };
}

export function pairedCallCompiler(census,worker,host,config,pass) {
  const plan = pairedCallPlan(config);
  const {owners,edges:[{block}]} = config;
  const control = pass === 'pairOriginal', carry = pass === 'pairCarry';
  const inline = carry || pass === 'pairInline';
  check(control || inline || pass === 'pairDirect','arm');
  const scan = transfer(census,'census','sites','paired_call_slot_v1',4,(buffer,ptr,n) => {
    check(n === 5 && ptr%4 === 0,'slot');
    return new Uint32Array(buffer,ptr,10).slice();
  });
  const emit = transfer(worker,'guard','publish','paired_inline_v1',6,receive);
  const bind = pairedBinder(census,worker);
  const verify = fragmentBinder({...host,source:true},(fragment,packet,words,[,version]) =>
    version === 0x72c00025 ? {fragment,packet,words} : null);
  const pending = new Map();
  let seen,forwarded = 0;
  function prepare(fragments,primary,chain,lowered = fragments) {
    check(!pending.size,'unconsumed output');
    plan.confirm(fragments,lowered);
    if (!fragments.some(f => plan.member(f.entry))) return;
    check(!seen && chain,'group');
    seen = owners.map(owner => {
      const i = fragments.findIndex(f => f.entry === owner.entry);
      const f = fragments[i], member = plan.member(owner.entry), job = f && primary.get(f.code);
      check(member && job?.compile && job.entry === f.entry && job.hash === member.hash &&
        job.end === member.ranges[0][1] && job.end <= 0x81800000,'primary owner');
      const data = job.compile(f);
      check(data,'binding');
      return {...data,...finalOwner(f,data.fragment,lowered[i]),ops:source(data,owner),f,job};
    });
    const [caller,target] = seen;
    check(!target.job.siblings,'target continuations');
    caller.job.siblings?.(fragments);
    check(match(caller.fragment.heapBases,0,target.fragment.heapBases),'common heap');
    const slot = site(census,scan,caller,owners[0],block,target.f.entry);
    const length = owners[1].lengths[0];
    const callee = directBody(bind,target,length);
    if (control) return;
    pending.set(target.f,callee);
    if (!inline) return;
    const available = carry ? slot.mask : 0;
    const body = emit(target.words.subarray(0,length),length,target.f.entry,slot.next,
      slot.depth,slot.label,available);
    check(body && (body.forwarded & ~available) === 0 && !!body.forwarded === carry,'inline mask');
    for (let mask = body.forwarded; mask; mask &= mask-1) ++forwarded;
    pending.set(caller.f,integrate(caller.final,slot,body));
  }
  return {
    group:plan.group,prepare,
    siblings:(end,result) => callerSiblings(owners[0],end,result),
    bind(result,words) { return plan.member(result.entry) ? verify(result,words) : null; },
    take(f) {
      if (!pending.has(f)) return null;
      check(seen.every(({job,f,current}) => current() && job.compile(f)),'stale source');
      const result = pending.get(f);
      pending.delete(f);
      return result;
    },
    async report() {
      check(seen && !pending.size,'incomplete pair');
      for (const [i,{ops}] of seen.entries()) check(await hash(ops) === owners[i].digest,'recipe source');
      return {...await plan.report(),edges:1,local:1,forwarded};
    }
  };
}
