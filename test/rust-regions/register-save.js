// SPDX-License-Identifier: GPL-2.0-or-later
// The guest decoder and store plan live in Rust. The host checks the
// analyzer's side of the contract and retains Dolphin's entire slow path.
import {fragmentBinder, installRam, transfer} from './expressions.js';

function charge(packet, words) {
  if (packet[7] !== 1 || packet[9] !== packet[2] + words.length * 4 ||
      packet[11] !== 4 || packet[12] !== words.length) return null;
  let total = 0;
  for (let i = 0; i < words.length; ++i) {
    const at = 13 + 12*i, word = words[i], major = word >>> 26;
    // The pinned analyzer treats even a narrow stmw as eleven cycles.
    // mfcr and addi cannot fault. blr is the only block terminator.
    const cycles = major === 47 ? 11 : 1;
    const safe = major === 14 || (major === 31 && (word >>> 1 & 1023) === 19);
    const flags = i === words.length - 1 ? 0x942 : safe ? 0x940 : 0x944;
    if (packet[at+2] !== cycles || packet[at+3] !== flags ||
        packet[at+4] !== 0xffffffff || packet[at+9] || packet[at+10]) return null;
    total += cycles;
  }
  return packet[10] === total ? total : null;
}

function receive(buffer, ptr, length, words) {
  if (length <= 20 || length > 32768 + 276) throw Error('Invalid register save size');
  const header = new DataView(buffer,ptr,length);
  const [heap,hot,fallback,locals,count] = [0,4,8,12,16].map(i => header.getUint32(i,true));
  const start = 20 + 4*count;
  if (count >= words.length || start >= length || length-start > 32768)
    throw Error('Invalid register save call count');
  const prefix = new Uint8Array(buffer,ptr+start,length-start).slice();
  if (locals !== 2 || hot < 2 || heap !== hot+1 || heap+5 >= fallback ||
      prefix[0] !== 2 || prefix[1] !== 64 || prefix.at(-1) !== 11 ||
      ![65,128,128,128,128,0].every((b,i) => prefix[hot+i] === b) ||
      fallback > prefix.length || (fallback === prefix.length) !== (count === 0) ||
      prefix[fallback-1] !== 11) throw Error('Invalid register save header');
  const calls = [];
  let end = fallback;
  for (let i = 0; i < count; ++i) {
    const offset = header.getUint32(20 + 4*i,true);
    if (offset <= end || offset+5 >= prefix.length ||
        ![16,128,128,128,128,0].every((b,j) => prefix[offset-1+j] === b))
      throw Error('Invalid register save interpreter site');
    calls.push(offset);
    end = offset+5;
  }
  return {heap,hot,fallback,locals,prefix,calls};
}

export function insertRegisterPrefix(f, start, {heap,hot,fallback,locals,prefix,calls}) {
  const {code:original,relocs} = f;
  if (start < 19 || original[17] !== 2 || original.length + prefix.length > 262144 ||
      relocs.length + calls.length >= 16384 || relocs.filter(r => r.kind === 'dispatch').length !== 1) return null;
  const moved = [];
  for (const r of relocs) {
    const end = r.offset + (r.kind === 'hint' ? 1 : 5);
    if (r.offset < 19 || (r.offset < start && end > start) ||
        (r.kind === 'dispatch' && r.offset !== original.length-32)) return null;
    moved.push({...r,offset:r.offset + (r.offset >= start ? prefix.length : 0)});
  }
  const code = new Uint8Array(original.length + prefix.length);
  code.set(original.subarray(0,start));
  code[17] += locals;
  code.set(prefix,start);
  code.set(original.subarray(start),start+prefix.length);
  moved.push(installRam(code,start+heap,f.heapBases[0]));
  for (const offset of calls) moved.push({kind:'import',name:'interpret',offset:start+offset});
  return {fragment:{...f,code,relocs:moved},imports:calls.length,prefix,hot:start+hot,fallback:start+fallback,
    edits:[{pc:f.entry,start,end:start,bytes:prefix,markers:[hot,fallback]}]};
}

export function registerSaveCompiler(module, host) {
  const scan = transfer(module,'region','publish','register_save_slot_v1',1,(buffer,ptr,length) => {
    if (length !== 16 || ptr % 4) throw Error('Invalid register save slot');
    return new Uint32Array(buffer,ptr,4).slice();
  });
  const emit = transfer(module,'region','publish','register_save_v1',3,receive);
  // Source capture can extend beyond blr. Bind the whole range before
  // slicing the exact analyzed prefix. The binder rechecks it at handoff.
  return fragmentBinder({...host,source:true}, (original,packet,source,args,resolve) => {
    if (args[1] !== 0x72c00025 || args[2] !== 0x48270000 || args[3] !== 0x225b3795 ||
        original.entries.length !== 1 || packet[12] < 2 || packet[12] > 64) return null;
    const words = source.subarray(0,packet[12]);
    const cycles = charge(packet,words);
    if (!cycles) return null;
    const body = emit(words,words.length,cycles,original.entry);
    if (!body) return null;
    const slot = ({code,entry}) => {
      const pair = scan(code,code.length);
      if (!pair || pair[0] !== entry || pair[2] !== cycles || pair[1] >= pair[3] ||
          pair[3] >= code.length) return null;
      return pair[1];
    };
    const start = slot(original);
    if (!start) return null;
    const {final,current} = resolve();
    if (final !== original && slot(final) !== start) return null;
    const result = insertRegisterPrefix(final,start,body);
    return result && current() ? {...result,words} : null;
  });
}
