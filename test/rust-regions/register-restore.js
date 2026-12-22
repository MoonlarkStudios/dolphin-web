// SPDX-License-Identifier: GPL-2.0-or-later
// Research only. Rust proves the exact PowerPC sequence and Wasm slot.
// Keep the alternate entry and the original budget/dispatch tail intact.
import {fragmentBinder, installRam, transfer} from './expressions.js';

const count = 22;
const charge = 41;

// The ordered source receipt includes overlapping public entries. The
// original one-range source snapshot is independently bound to the job.
function select(packet) {
  const receipt = [], blocks = new Map();
  let selected;
  for (let at = 8; at < packet.length;) {
    const [pc,end,cycles,flags,n] = packet.subarray(at,at+5);
    blocks.set(pc,at);
    receipt.push(pc,n);
    for (let i = 0; i < n; ++i) receipt.push(packet[at+6+12*i]);
    if (n === count && packet[at+6] >>> 26 === 46) {
      if (selected || end !== pc + 4*count || cycles !== charge || flags) return null;
      selected = {at,pc,end};
    }
    at += 5 + 12*n;
  }
  if (!selected) return null;
  const {at,pc,end} = selected;
  const alternate = blocks.get(pc+4);
  if (!alternate || !blocks.has(end) || packet[alternate+1] !== end ||
      packet[alternate+2] !== charge-11 || packet[alternate+3] || packet[alternate+4] !== count-1)
    return null;
  for (let i = 0; i < count; ++i) {
    const op = at + 5 + 12*i;
    const load = i % 2 === 1, cr = i === 16;
    const expected = [!i ? 11 : load || cr ? 1 : 2, cr ? 0x940 : 0x944, 0xffffffff,
      !i || load ? 8 : 16, !i ? 0xffffe000 : load ? 16 : 0,
      i === count-1 ? 0 : 0x18, 0, 0, 0, cr ? 0xffff : 0];
    if (expected.some((v,j) => packet[op+2+j] !== v ||
        (i && packet[alternate+7+12*(i-1)+j] !== v))) return null;
  }
  return {pc,receipt:Uint32Array.from(receipt)};
}

function receive(buffer, ptr, length) {
  const header = new DataView(buffer,ptr,length);
  const [heap,hot,fallback,calls] = [0,4,8,12].map(i => header.getUint32(i,true));
  const start = 16 + 4*calls;
  if (calls !== 3 || start >= length || length-start >= 32768) throw Error('Invalid restore size');
  const prefix = new Uint8Array(buffer,ptr+start,length-start).slice();
  const offsets = Array.from({length:calls}, (_,i) => header.getUint32(16+4*i,true));
  const match = (at,values) => values.every((v,i) => prefix[at+i] === v);
  if (!match(0,[2,64,2,64]) || hot <= 4 || heap !== hot+1 || heap+5 >= fallback ||
      !match(hot,[65,128,128,128,128,0]) || !match(fallback-3,[12,1,11]) ||
      !match(prefix.length-2,[0,11])) throw Error('Invalid restore header');
  let previous = fallback;
  for (const offset of offsets) {
    if (offset <= previous || !match(offset-1,[16,128,128,128,128,0]))
      throw Error('Invalid restore interpreter site');
    previous = offset+5;
  }
  return {prefix,heap,hot,fallback,offsets};
}

// Re-scan after lowering. Earlier expressions can shrink, and the
// original slow path itself can contain rewritten memory guards.
function locate(scan, {code,relocs,heapBases}, pc, instructions) {
  const input = new Uint8Array(instructions.byteLength + code.length);
  const header = new DataView(input.buffer);
  instructions.forEach((word,i) => header.setUint32(i*4,word,true));
  input.set(code,instructions.byteLength);
  const slot = scan(input,code.length,pc);
  if (!slot) return null;
  const [start,end,cost] = slot;
  if (cost !== charge || start < 19 || end <= start || end >= code.length-32) return null;
  const heap = new Uint8Array(5);
  installRam(heap,0,heapBases[0]);
  // The lmw has a single RAM guard and an unlikely halt after system.
  // Each following scalar load has its own guard and read helper.
  const expected = [true,...Array(19).fill('ram_base'),'system',false];
  for (let i = 0; i < 11; ++i) expected.push(true,'ram_base','read_u32');
  let index = 0, dispatch = 0, previous = start;
  for (const r of relocs) {
    const limit = r.offset + (r.kind === 'hint' ? 1 : 5);
    if (r.offset < 19 || (r.offset < start && limit > start) || (r.offset < end && limit > end)) return null;
    if (r.kind === 'dispatch') {
      if (r.offset !== code.length-32) return null;
      ++dispatch;
    }
    if (r.offset < start || r.offset >= end) continue;
    if (r.offset < previous) return null;
    previous = limit;
    const target = expected[index++];
    if (typeof target === 'boolean') {
      // The two multiple-load branches have void type. Each scalar
      // guard yields an i32 from either the fast load or the helper.
      const type = !target || index === 1 ? 64 : 127;
      if (r.kind !== 'hint' || r.likely !== target || code[r.offset] !== 4 || code[r.offset+1] !== type)
        return null;
    } else if (target === 'ram_base') {
      if (r.kind !== 'heap' || r.name !== target || r.form !== 'const' || code[r.offset-1] !== 65 ||
          !heap.every((byte,i) => code[r.offset+i] === byte)) return null;
    } else if (!target || r.kind !== 'import' || r.name !== target ||
        ![16,128,128,128,128,0].every((byte,i) => code[r.offset-1+i] === byte)) return null;
  }
  return dispatch === 1 && index === expected.length ? {start,end} : null;
}

function wrap(owner, {start,end}, {prefix,heap,hot,fallback,offsets}, pc) {
  const {code:original} = owner;
  if (original.length + prefix.length + 1 > 262144 || owner.relocs.length + offsets.length >= 16384)
    return null;
  const code = new Uint8Array(original.length+prefix.length+1);
  code.set(original.subarray(0,start));
  code.set(prefix,start);
  code.set(original.subarray(start,end),start+prefix.length);
  code[end+prefix.length] = 11;
  code.set(original.subarray(end),end+prefix.length+1);
  const relocs = owner.relocs.map(r => ({...r,offset:r.offset +
    (r.offset >= start ? prefix.length : 0) + Number(r.offset >= end)}));
  relocs.push(installRam(code,start+heap,owner.heapBases[0]));
  for (const offset of offsets) relocs.push({kind:'import',name:'interpret',offset:start+offset});
  // The insertion receipt describes only new bytes. The full placed body
  // separately binds the original expression and both splice boundaries.
  const bytes = new Uint8Array(prefix.length+1);
  bytes.set(prefix);
  bytes[prefix.length] = 11;
  return {fragment:{...owner,code,relocs},imports:offsets.length,prefix,
    hot:start+hot,fallback:start+fallback,start,end,
    edits:[{pc,start,end,bytes,markers:[hot,fallback]}]};
}

export function registerRestoreCompiler(module, host, simd = true) {
  const scan = transfer(module,'region','publish','register_restore_slot_v1',2,(buffer,ptr,length) => {
    if (length !== 12) throw Error('Invalid restore slot');
    const header = new DataView(buffer,ptr,length);
    return [0,4,8].map(i => header.getUint32(i,true));
  });
  const emit = transfer(module,'region','publish','register_restore_v1',4,receive);
  return fragmentBinder({...host,source:true}, (original,packet,source,args,resolve) => {
    if (args[1] !== 0x72c00025 || typeof simd !== 'boolean' ||
        !(args[2] === 0x48270000 && args[3] === 0x225b3795 ||
          args[2] === 0xc8270000 && args[3] === 0x9ad4b883)) return null;
    const selection = select(packet);
    if (!selection) return null;
    const {pc,receipt} = selection;
    const first = (pc-original.entry)/4;
    const instructions = source.subarray(first,first+count);
    const raw = locate(scan,original,pc,instructions);
    if (!raw) return null;
    const {final,current} = resolve();
    const slot = final === original ? raw : locate(scan,final,pc,instructions);
    if (!slot) return null;
    const body = emit(instructions,count,pc,charge,Number(simd));
    const result = body && wrap(final,slot,body,pc);
    return result && current() ? {...result,receipt} : null;
  });
}
