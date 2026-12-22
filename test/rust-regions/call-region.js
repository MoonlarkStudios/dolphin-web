// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only direct call compiler. One public caller, its private original
// body, and the existing, separately callable C++ leaf in the same module.
import {installRam, transfer} from './expressions.js';
import {matchesWordReturn} from './word-return.js';

const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const match = (bytes, offset, seq) => seq.every((v,i) => bytes[offset+i] === v);

function matchesCaller({entry, entries, layout}, words, packet) {
  const split = packet?.[12];
  if (!(packet instanceof Uint32Array) || !(packet.buffer instanceof ArrayBuffer) ||
      !u32(entry) || entry % 4 || !u32(entry + 4*words.length) || !Array.isArray(entries) ||
      entries.length !== 2 || entries[0] !== entry || entries[1] !== entry+4*split ||
      layout !== 0x225b3795 || split < 2 || split > 16 || words.length !== split+4 ||
      packet.length !== 18 + 12*words.length || !(packet[5] || packet[6]) ||
      !match(packet, 0, [0x31414e41, packet.length, entry, 0x48270000, layout]) ||
      packet[7] !== 2) return false;
  let at = 8, i = 0;
  for (const n of [split,4]) {
    const pc = entry + 4*i;
    if (!match(packet, at, [pc, pc + 4*n, n+1, i ? 4 : 0, n])) return false;
    at += 5;
    for (let j = 0; j < n; ++j, ++i, at += 12) {
      const word = words[i], spr = word & ~0x03e00000;
      const cost = spr === 0x7c0903a6 || spr === 0x7c0803a6 ? 2 : 1;
      const alu = word >>> 26 === 14 || (word & 0xfc0007ff) === 0x7c000378;
      const flags = j === n-1 ? 0x942 : alu ? 0x940 : 0x944;
      if (!u32(word) || !match(packet, at, [entry + 4*i, word, cost, flags, 0xffffffff])) return false;
    }
  }
  return true;
}

function signed(value) {
  const bytes = [];
  while (value < -64 || value > 63) {
    bytes.push(128 | (value & 127));
    value >>= 7;
  }
  return [...bytes, value & 127];
}

// multi_entry checks the internal control structure and budget tail.
// Additionally require the observed entry frame, both cycle charges,
// branch to the continuation and the depth-sensitive miss protocol.
function callerSites({entries, code, relocs}, leaf, sites, split) {
  if (!sites || sites[0] !== 19 || sites[1] !== 1 || sites.at(-1) !== 2 ||
      !match(code, 0, leaf.code.subarray(0,56))) return false;
  const starts = [];
  for (let i = 0; i < sites.length; i += 2)
    if (sites[i+1] > 3) {
      if (sites[i+1] !== entries[starts.length]) return false;
      starts.push(sites[i]);
    }
  const charge = (cycles,depth) => [32,58,65,cycles,107,34,58,65,0,76,13,depth];
  const branch = [...charge(split+1,3),32,56,65,...signed(entries[1]|0),70,13,0,65,0,33,63,12,2,11];
  const end = [...charge(5,2),65,1,33,63,12,1,11];
  const miss = sites.at(-2);
  const tail = [32,0,32,56,54,2,0,32,0,32,56,54,2,4,32,0,32,58,54,2,240,5,
    32,63,32,0,40,2,160,145,5,65,0,71,113,4,64,65,3,15,11,32,0,18];
  return starts.length === 2 && match(code, starts[1]-branch.length, branch) &&
    match(code, miss-end.length, end) && match(code, miss, tail) &&
    relocs.find(r => r.kind === 'dispatch').offset === miss + tail.length;
}

function receive(buffer, ptr, length) {
  if (length <= 28 || length > 4124) throw Error('Invalid direct call size');
  const fields = new DataView(buffer, ptr, 28);
  const [heap, delegate, dispatch, hot, second, continuation, fallback] =
    Array.from({length:7}, (_,i) => fields.getUint32(4*i, true));
  const prefix = new Uint8Array(buffer, ptr+28, length-28).slice();
  const slot = (at, op) => match(prefix, at-1, [op,128,128,128,128,0]);
  if (!slot(heap, 65) || !slot(delegate, 18) || !slot(dispatch, 18) ||
      heap + 5 > hot || hot >= second || second >= continuation || continuation >= dispatch-1 ||
      dispatch + 6 !== fallback || fallback !== delegate-3 || delegate+6 !== prefix.length ||
      !match(prefix,dispatch-3,[32,0,18]) || !match(prefix,fallback-1,[11,32,0,18]) ||
      ![32,65].includes(prefix[hot]) || ![32,65].includes(prefix[second]) ||
      prefix[continuation] !== 32 || prefix.at(-1) !== 11)
    throw Error('Invalid direct call sites');
  return {prefix, heap, delegate, dispatch, hot, second, continuation, fallback};
}

export function callRegionBinder(census, worker, mode) {
  const scanner = name => transfer(census, 'census', 'sites', name, 1, (buffer, ptr, pairs) => {
    if (pairs > 32768 || ptr % 4) throw Error('Invalid call slots');
    return new Uint32Array(buffer, ptr, pairs*2).slice();
  });
  const caller = scanner('multi_entry_v1'), callee = scanner('word_return_slot_v1');
  const emit = transfer(worker, 'region', 'publish', 'call_region_v1', 5, receive);
  return ([f,g], [a,b], [p,q]) => {
    if (![f,g].every(body => body?.code instanceof Uint8Array && body.code.length &&
        body.code.length <= 262144 && Array.isArray(body.relocs) &&
        body.relocs.filter(r => r.kind === 'dispatch').length === 1) ||
        !matchesCaller(f,a,p) || !matchesWordReturn(g,b,q) ||
        !(f.entry + 4*a.length <= g.entry || g.entry + 4*b.length <= f.entry) ||
        !Array.isArray(f.heapBases) || f.heapBases.length !== 2 || !match(f.heapBases,0,g.heapBases))
      return null;
    const slots = callee(g.code, g.code.length);
    if (slots?.length !== 4 || !match(slots,0,[g.entry,4,g.entries[1],2]) ||
        !callerSites(f,g,caller(f.code, f.code.length),p[12])) return null;
    const words = Uint32Array.from([...a,...b]);
    const result = emit(words, words.length, f.entry, g.entry, p[12], Number(mode));
    if (!result) return null;
    const {prefix, heap, delegate, dispatch, hot, second, continuation, fallback} = result;
    const code = prefix.slice();
    const relocs = [installRam(code, heap, f.heapBases[0]), {kind:'dispatch', offset:dispatch},
      {kind:'cold', offset:delegate}];
    const cold = {code:f.code, relocs:f.relocs};
    return {fragment:{...f,code,relocs,cold},prefix,hot,second,continuation,fallback};
  };
}
