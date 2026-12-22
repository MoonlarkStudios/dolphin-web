// SPDX-License-Identifier: GPL-2.0-or-later
// Assembly experiment on trusted, claimed fragments in one module.
// No private result may cross a public call, cap or dispatcher.
import {transfer} from './expressions.js';
import {CheckedBatch,sameBody} from './pipeline.js';
import {bindTransfers,relocateTransfers} from './transfer-probe.js';

const matches = (code,at,bytes) => at >= 0 && bytes.every((b,i) => code[at+i] === b);
const aligned = pc => Number.isInteger(pc) && pc > 0 && pc <= 0xffffffff && !(pc%4);
function check(ok) {
  if (!ok) throw Error('Unverified private return');
}

function readEdits(buffer,ptr,length) {
  check(length > 12 && length <= 268);
  const view = new DataView(buffer,ptr,length);
  const [at,a,b] = [0,4,8].map(i => view.getUint32(i,true));
  check(12+a+b === length && a > 0 && a <= 128 && b > 0 && b <= 128);
  const callee = new Uint8Array(buffer,ptr+12,a).slice();
  const caller = new Uint8Array(buffer,ptr+12+a,b).slice();
  check(matches(callee,0,[32,56,65]) && matches(callee,a-7,[65,0,32,58,107,15,11]) &&
    matches(caller,0,[65,0,72,4,64]) && matches(caller,b-3,[5,32,3]));
  return {at,callee,caller};
}

// Insert at verified instruction boundaries. Move an entire immediate
// or leave it in place, never split it. Preserve relocation order.
function insert({code,relocs},edits) {
  const size = edits.reduce((n,[,bytes]) => n+bytes.length,code.length);
  check(size <= 262144);
  const body = new Uint8Array(size);
  let from = 0, out = 0;
  for (const [at,bytes] of edits) {
    check(at >= 19 && at > from && at < code.length);
    body.set(code.subarray(from,at),out);
    out += at-from;
    body.set(bytes,out);
    out += bytes.length;
    from = at;
  }
  body.set(code.subarray(from),out);
  const moved = relocs.map(r => {
    let offset = r.offset;
    const end = offset+(r.kind === 'hint' ? 1 : 5);
    check(Number.isInteger(offset) && offset >= 19 && end <= code.length);
    for (const [at,bytes] of edits) {
      if (r.offset >= at) offset += bytes.length;
      else check(end <= at);
    }
    return {...r,offset};
  });
  return {code:body,relocs:moved};
}

// For a changed dispatch head, independently reproduce the whole batch
// and follow the verified exit through its original budget hint. Never
// infer the status sequence from a substring of an unrecognized body.
function verifiedCaller(from,{original,lowering}) {
  check(original && !original.cold && original.code.length <= 262144 &&
    original.entry === from.entry && original.layout === from.layout);
  const batch = new CheckedBatch(lowering,f => f);
  const actual = batch.lower(original);
  check(batch.report().matched === 1 && sameBody(actual,from));
  return original;
}

export function privateReturnBuilder(worker,census) {
  const scanner = name => transfer(census,'census','sites',name,1,(buffer,ptr,pairs) => {
    check(pairs <= 512 && !(pairs%8) && !(ptr%4));
    return new Uint32Array(buffer,ptr,2*pairs).slice();
  });
  const scan = scanner('transfers_v1'), intervals = scanner('transfer_ranges_v1');
  const slot = transfer(worker,'region','publish','private_caller_v1',4,(buffer,ptr,length) => {
    check(length === 40 && !(ptr%4));
    return new Uint32Array(buffer,ptr,10).slice();
  });
  const emit = transfer(worker,'region','publish','private_return_v1',3,readEdits);
  return (fragments,pc,mode,binding) => {
    check(aligned(pc) && ['copy','budget'].includes(mode));
    const owners = new Map();
    for (const f of fragments) {
      check(!f.cold && f.entries.includes(f.entry) && f.entries.length <= 64);
      for (const entry of f.entries) {
        check(aligned(entry) && !owners.has(entry));
        owners.set(entry,f);
      }
    }
    const from = owners.get(pc);
    if (!from || ![0x225b3795,0x9ad4b883].includes(from.layout) || from.code.length > 262144)
      return null;
    const ranges = scan(from.code,from.code.length);
    if (!ranges && !binding) return null;
    const prior = ranges ? from : verifiedCaller(from,binding);
    const input = ranges ?? intervals(prior.code,prior.code.length);
    if (!input) return null;
    const sites = ranges ? bindTransfers(from,ranges,owners) : relocateTransfers(prior,from,input,owners);
    const site = sites.find(s => s.pc === pc);
    if (site?.kind !== 'direct' || !site.local || owners.get(site.lr) !== from) return null;
    const {target,lr,invoke,propagate,cap,resume,redispatch} = site;
    const to = owners.get(target);
    if (from === to || to.entries.length !== 1 || to.code.length > 262144) return null;
    check(to.layout === from.layout && from.heapBases?.length === 2 && to.heapBases?.length === 2 &&
      matches(from.heapBases,0,to.heapBases));
    const proof = slot(prior.code,prior.code.length,pc,target,lr);
    if (!proof) return null;
    if (!ranges) {
      const delta = invoke+1-proof[1];
      const index = sites.indexOf(site)*16;
      check(input[index+1] === pc && input[index+2] === proof[6] &&
        input[index+15] === proof[5] && site.budget === proof[6]+delta);
      for (const i of [0,1,4,5]) proof[i] += delta;
    }
    const [insertAt,call,depth,label,jump,end] = proof;
    const start = propagate-5, join = redispatch ? redispatch-5 : end-2;
    const {code} = from;
    check(insertAt === cap+7 && call === invoke+1 && jump === cap+1 && end < code.length &&
      depth === from.entries.length-from.entries.indexOf(pc) &&
      label === from.entries.indexOf(lr)-from.entries.indexOf(pc)-1 &&
      invoke+6 < start && start < resume && resume < join && code[end] === 11 &&
      matches(code,start-2,[34,3,65,3,71,4,64]) && matches(code,join-8,[32,0,40,2,240,5,33,58]) &&
      matches(code,join,redispatch ? [32,64,69,13,label] : [12,label]));
    const edit = emit(to.code,to.code.length,target,lr);
    if (!edit) return null;
    check(matches(to.code,edit.at-2,[13,2,65,1,33,63,12,1]) &&
      to.relocs.filter(r => r.kind === 'dispatch').length === 1 &&
      to.relocs.every(r => ['dispatch','import','heap','hint'].includes(r.kind)));
    const fast = mode === 'budget';
    if (to.code.length+edit.callee.length > 262144 || code.length+edit.caller.length+1 > 262144)
      return null;
    const cold = insert(to,fast ? [[edit.at,edit.callee]] : []);
    const changed = insert(from,fast ? [[start,edit.caller],[join,[11]]] : []);
    const linked = changed.relocs.filter(r => r.kind === 'call' && r.offset === call);
    check(linked.length === 1 && linked[0].targetPc === target);
    linked[0].kind = 'privateCall';
    // Both branches of the original continuation gate remain in place.
    // Count transfers only after restoring all frame fields.
    const caller = fragments.indexOf(from);
    return {fragments:fragments.with(caller,{...from,...changed,cold}),caller,relocated:!ranges,
      edits:{call,cap,start,join,at:edit.at,callee:edit.callee,caller:edit.caller},
      accepted:fast ? start+edit.caller.length-3 : null, fallback:fast ? start+edit.caller.length-2 : null};
  };
}
