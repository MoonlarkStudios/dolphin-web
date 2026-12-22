// SPDX-License-Identifier: GPL-2.0-or-later
// Direct compilation of two contiguous, independently callable blocks.
import {fragmentBinder, installRam, transfer} from './expressions.js';

const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const zero = [128,128,128,128,0];

// Both analyzer records must end in an LR return. Only the loads can
// fault. Other forms (including a skipped operation) must stay original.
export function matchesWordReturn({entry, entries, layout, heapBases}, words, packet) {
  if (!u32(entry) || entry % 4 || !u32(entry + 24) || !Array.isArray(entries) ||
      entries.length !== 2 || entries[0] !== entry || entries[1] !== entry + 16 ||
      layout !== 0x225b3795 || !Array.isArray(heapBases) || heapBases.length !== 2 ||
      !heapBases.every(v => u32(v) && v && !(v % 4)) ||
      !(packet instanceof Uint32Array) || !(packet.buffer instanceof ArrayBuffer) ||
      packet.length !== 90 || words?.length !== 6 || packet[0] !== 0x31414e41 ||
      packet[1] !== packet.length || packet[2] !== entry || packet[3] !== 0x48270000 ||
      packet[4] !== layout || !(packet[5] || packet[6]) || packet[7] !== 2) return false;
  let at = 8, i = 0;
  for (const n of [4,2]) {
    const start = entry + 4*i;
    if (packet[at] !== start || packet[at+1] !== start + 4*n || packet[at+2] !== n ||
        packet[at+3] !== 4 || packet[at+4] !== n) return false;
    at += 5;
    for (let j = 0; j < n; ++j, ++i, at += 12) {
      const flags = i < 2 ? 0x944 : j === n-1 ? 0x942 : 0x940;
      if (!u32(words[i]) || packet[at] !== entry + 4*i || packet[at+1] !== words[i] ||
          packet[at+2] !== 1 || packet[at+3] !== flags || packet[at+4] !== 0xffffffff) return false;
    }
  }
  return true;
}

function receive(buffer, ptr, length) {
  if (length <= 20 || length > 1044) throw Error('Invalid direct return size');
  const fields = new DataView(buffer, ptr, 20);
  const [heap, delegate, hot, second, fallback] =
    Array.from({length:5}, (_, i) => fields.getUint32(4*i, true));
  const prefix = new Uint8Array(buffer, ptr+20, length-20).slice();
  const slot = (at, op) => prefix[at-1] === op && zero.every((n,i) => prefix[at+i] === n);
  if (!slot(heap, 0x41) || !slot(delegate, 0x12) || heap + 5 > hot || hot >= second ||
      second >= fallback || fallback + 1 >= delegate || prefix[hot] !== 0x20 ||
      prefix[second] !== 0x20 || prefix[fallback] !== 0x0b || prefix.at(-1) !== 0x0b)
    throw Error('Invalid direct return sites');
  return {prefix, heap, delegate, hot, second, fallback};
}

export function wordReturnBinder(census, worker) {
  const scan = transfer(census, 'census', 'sites', 'word_return_slot_v1', 1, (buffer, ptr, pairs) => {
    if (pairs !== 2) throw Error('Invalid return slots');
    return new Uint32Array(buffer, ptr, 4).slice();
  });
  const emit = transfer(worker, 'region', 'publish', 'word_return_v1', 2, receive);
  return (f, words, packet) => {
    if (!matchesWordReturn(f, words, packet) || !(f.code instanceof Uint8Array) ||
        !f.code.length || f.code.length > 262144 || !Array.isArray(f.relocs) ||
        f.relocs.filter(r => r.kind === 'dispatch').length !== 1) return null;
    const result = emit(Uint32Array.from(words), 6, f.entry);
    if (!result) return null;
    const slots = scan(f.code, f.code.length);
    if (!slots || slots[0] !== f.entry || slots[1] !== 4 ||
        slots[2] !== f.entries[1] || slots[3] !== 2) return null;
    const {prefix, heap, delegate, hot, second, fallback} = result;
    const code = prefix.slice();
    const relocs = [installRam(code, heap, f.heapBases[0]), {kind:'cold', offset:delegate}];
    const cold = {code:f.code, relocs:f.relocs};
    return {fragment:{...f, code, relocs, cold}, prefix, hot, second, fallback};
  };
}

export function wordReturnCompiler(census, worker, host) {
  const bind = wordReturnBinder(census, worker);
  // The live source can extend past the second return. Authenticate the
  // complete source before considering its six analyzed instructions.
  return fragmentBinder({...host, source:true}, (f, packet, words) =>
    bind(f, words.subarray(0,6), packet));
}
