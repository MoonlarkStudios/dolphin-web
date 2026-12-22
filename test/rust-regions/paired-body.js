// SPDX-License-Identifier: GPL-2.0-or-later
// The live host additionally binds the source, hash, heap and final
// ownership through fragmentBinder. This adapter also serves the oracle.
import {fragmentBinder, installRam, transfer} from './expressions.js';

const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const zero = [128, 128, 128, 128, 0];

function receive(buffer, ptr, length, words, split) {
  const fields = split ? 7 : 5;
  if (length <= fields * 4 || length > 65536) throw Error('Invalid paired body size');
  const input = new DataView(buffer, ptr, length);
  const word = i => input.getUint32(i * 4, true);
  const count = word(0), heap = word(1), hot = word(2), cold = word(3), interpreted = word(4);
  const expected = words.length - 1 + words.reduce((n, w) => n + Number(w >>> 26 === 4), 0);
  const header = 4 * (fields + count);
  if (count !== expected || header >= length) throw Error('Invalid paired imports');
  const prefix = new Uint8Array(buffer, ptr + header, length - header).slice();
  const cut = split ? word(5) : 0;
  const code = prefix.subarray(cut);
  const site = (bytes, at, op) => bytes[at-1] === op && zero.every((v,i) => bytes[at+i] === v);
  if (!site(code, heap, 0x41) || !interpreted || interpreted >= (split ? cut : heap) || heap + 5 >= cold ||
      cold >= hot || code[cold] !== 5 || code[hot] !== 11 || code.at(-1) !== 11)
    throw Error('Invalid paired arm');
  const imports = [], privateImports = [];
  let last = interpreted;
  for (let i = 0; i < count; ++i) {
    const at = word(i + fields), first = i < words.length - 1;
    if (i === words.length - 1) last = heap + 5;
    const limit = first ? (split ? cut : heap) : cold;
    if (at <= last || at + 5 >= limit || !site(first ? prefix : code, at, 0x10))
      throw Error('Invalid paired helper');
    const sites = split && first ? privateImports : imports;
    sites.push({kind:'import', name:first ? 'interpret' : 'fp', offset:at});
    last = at + 5;
  }
  if (split) {
    const offset = word(6);
    if (offset <= hot || offset + 8 !== code.length || !site(code, offset, 0x12))
      throw Error('Invalid private return');
    imports.push({kind:'cold', offset});
  }
  return {prefix, code, cut, heap, imports, privateImports, hot, cold, interpreted};
}

function packetMatches({entry, entries, layout, heapBases}, words, packet) {
  if (!u32(entry) || entry % 4 || !Array.isArray(entries) || entries.length !== 1 || entries[0] !== entry ||
      layout !== 0x225b3795 || !Array.isArray(heapBases) || heapBases.length !== 2 ||
      !heapBases.every(v => u32(v) && v && !(v % 4)) ||
      !(packet instanceof Uint32Array) || !(packet.buffer instanceof ArrayBuffer) ||
      packet.length !== 13 + 12 * words.length || !words.length || words.length > 256 ||
      packet[0] !== 0x31414e41 || packet[1] !== packet.length || packet[2] !== entry ||
      packet[3] !== 0x48270000 || packet[4] !== layout || !(packet[5] || packet[6]) ||
      packet[7] !== 1 || packet[8] !== entry || packet[9] !== entry + 4 * words.length ||
      packet[10] !== words.length || packet[11] !== 12 || packet[12] !== words.length) return false;
  for (let i = 0; i < words.length; ++i) {
    const at = 13 + 12*i, flags = packet[at+3];
    if (!u32(words[i]) || packet[at] !== entry + 4*i || packet[at+1] !== words[i] ||
        packet[at+2] !== 1 || flags >= 4096 || !(flags & 2048) ||
        (flags & 59) !== (i === words.length-1 ? 2 : 0)) return false;
  }
  return true;
}

function prepend(f, start, body) {
  const {code:original, relocs, heapBases:[ram]} = f;
  const {cut, heap, imports, hot, cold, interpreted, privateImports} = body;
  const prefix = cut ? body.prefix.subarray(0, cut) : body.code;
  const locals = cut ? [] : [32, 0x7b, 30, 0x7f];
  if (start < 19 || original.length + prefix.length + locals.length > 262144 || !Array.isArray(relocs)) return null;
  const code = new Uint8Array(original.length + prefix.length + locals.length);
  // Add the RAM base, FPRs 66..97 and checked MEM1 offsets 98..127.
  // Original local indices and every original branch depth are unchanged.
  code.set(original.subarray(0, 19));
  if (!cut) {
    code[0] = 11;
    code[17] = 3;
  }
  code.set(locals, 19);
  code.set(original.subarray(19, start), 19 + locals.length);
  const at = start + locals.length;
  code.set(prefix, at);
  const fallback = at + prefix.length;
  code.set(original.subarray(start), fallback);
  const moved = [];
  for (const r of relocs) {
    const end = r.offset + (r.kind === 'hint' ? 1 : 5);
    if (!u32(r.offset) || r.offset < 19 || end > original.length ||
        (r.offset < start && end > start)) return null;
    moved.push({...r, offset:r.offset + locals.length + (r.offset >= start ? prefix.length : 0)});
  }
  if (cut) {
    // The hot function has no call into the region dispatcher. On a
    // depth-zero exit the private original will miss its own entry.
    if (relocs.filter(r => r.kind === 'dispatch').length !== 1) return null;
    for (const r of privateImports) moved.push({...r, offset:at+r.offset});
    const publicCode = body.code.slice();
    const publicSites = [installRam(publicCode, heap, ram), ...imports];
    const fragment = {...f, code:publicCode, relocs:publicSites, cold:{code, relocs:moved}};
    return {fragment, hot, cold, interpreted:at+interpreted, fallback, prefix:body.prefix};
  }
  moved.push(installRam(code, at+heap, ram));
  for (const r of imports) moved.push({...r, offset:at+r.offset});
  return {fragment:{...f, code, relocs:moved}, hot:at+hot, cold:at+cold, interpreted:at+interpreted,
    fallback, prefix};
}

// The paired call and the standalone public owner must install precisely
// the same prefix. Preserve the checked batch result as the fallback.
export function directBody(bind,{fragment,final,words,packet},length) {
  const input = words.subarray(0,length);
  const original = bind(fragment,input,packet);
  if (!original) throw Error('Invalid paired call original target');
  const body = final === fragment ? original : bind(final,input,packet);
  if (!body || body.prefix.length !== original.prefix.length ||
      !original.prefix.every((v,i) => v === body.prefix[i]))
    throw Error('Invalid paired call lowered target');
  const {hot,cold,interpreted,fallback,prefix:bytes} = body;
  const start = fallback-bytes.length;
  return {fragment:body.fragment,edits:[{pc:fragment.entry,start,end:start,bytes,
    markers:[hot-start,cold-start,interpreted-start,fallback-start]}],caller:false,
    links:length+input.reduce((n,word) => n+Number(word>>>26 === 4),0)};
}

// Capture can include source words past the return. Validate all of them
// with the live fragment binder, then compile only the analyzed prefix.
export function pairedCompiler(census, worker, host) {
  const bind = pairedBinder(census, worker, host);
  return fragmentBinder({...host, source:true}, (f, packet, words) =>
    bind(f, words.subarray(0, packet[12]), packet));
}

export function pairedBinder(census, worker, {split = false} = {}) {
  if (typeof split !== 'boolean') throw Error('Invalid paired body mode');
  // The lab packs both functions in one module. Keep separate instances
  // and disallow access to the other copy protocol during each job.
  const reject = () => { throw Error('Unexpected paired import'); };
  const shared = census === worker && !split;
  const scan = transfer(census, 'census', 'sites', 'paired_slot_v1', 1, (buffer, ptr, n) => {
    if (n !== 2) throw Error('Invalid paired slot');
    return new Uint32Array(buffer, ptr, 4).slice();
  }, shared ? {guard:{read:reject,publish:reject}} : undefined);
  const emit = transfer(worker, 'guard', 'publish', split ? 'paired_split_v1' : 'paired_body_v1', 2,
    (buffer, ptr, length, words) => receive(buffer, ptr, length, words, split),
    shared ? {census:{read:reject,sites:reject}} : undefined);
  return (f, words, packet) => {
    if (!packetMatches(f, words, packet)) return null;
    const body = emit(Uint32Array.from(words), words.length, f.entry);
    if (!body) return null;
    const slot = scan(f.code, f.code.length);
    if (!slot || slot[0] !== f.entry || slot[2] !== words.length ||
        slot[1] >= slot[3] || slot[3] >= f.code.length) return null;
    return prepend(f, slot[1], body);
  };
}
