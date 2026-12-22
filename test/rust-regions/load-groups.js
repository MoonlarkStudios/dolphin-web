// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic adapter only. A fast arm in front of an original group of
// lwz operations leaves the complete Dolphin path available on a miss.
import {fragmentBinder, transfer} from './expressions.js';

const stride = 16;
const paddedZero = [0x80, 0x80, 0x80, 0x80, 0];
const matches = (code, offset, bytes) => bytes.every((b, i) => b === code[offset + i]);

function heapImmediate(base) {
  return [128 | (base & 127), 128 | (base >>> 7 & 127), 128 | (base >>> 14 & 127),
    128 | (base >>> 21 & 127), (base >> 28) & 127];
}

// Independently bind the scanner's immediates to the original helper and
// heap. Only the typed relocation list identifies the two destinations.
function checkedSlots({entries, code, heapBases, relocs}, slots) {
  if (!slots || slots.length !== entries.length * stride) return false;
  const ram = heapImmediate(heapBases[0]);
  const expected = new Map();
  const hints = new Set();
  const ranges = [];
  let last = 0;
  for (let i = 0; i < slots.length; i += stride) {
    const row = slots.subarray(i, i + stride);
    const [pc, start, end, count] = row;
    if (pc !== entries[i / stride]) return false;
    if (!start) {
      if (row.subarray(1).some(Boolean)) return false;
      continue;
    }
    if (start <= last || end <= start || end >= code.length || count < 2 || count > 4 ||
        row.subarray(4 + count, 8).some(Boolean) || row.subarray(8 + 2 * count).some(Boolean)) return false;
    let at = start;
    for (let j = 0; j < count; ++j) {
      const heap = row[8 + j * 2], read = row[9 + j * 2];
      if (heap < at + 3 || read < heap + 6 || read + 5 > end ||
          !matches(code, heap - 3, [4, 0x7f, 0x41, ...ram]) ||
          !matches(code, read - 1, [0x10, ...paddedZero])) return false;
      hints.add(heap - 3);
      expected.set(heap, 'heap');
      expected.set(read, 'import');
      at = read + 5;
    }
    last = end;
    ranges.push([start, end]);
  }
  if (!ranges.length) return false;
  for (const r of relocs) {
    const stop = r.offset + (r.kind === 'hint' ? 1 : 5);
    if (!ranges.some(([start, end]) => stop > start && r.offset < end)) continue;
    if (r.kind === 'hint' && hints.has(r.offset)) continue;
    if (expected.get(r.offset) !== r.kind) return false;
    if (r.kind === 'heap' ? r.name !== 'ram_base' || r.form !== 'const' : r.name !== 'read_u32')
      return false;
    expected.delete(r.offset);
  }
  return expected.size === 0;
}

function readGroups(buffer, ptr, length, input) {
  if (length < 16 || length > 32768) throw Error('Invalid load publication');
  const data = new DataView(buffer, ptr, length);
  const word = offset => data.getUint32(offset, true);
  const count = word(8);
  if (word(0) !== 0x314c5845 || word(4) !== length || !count || count > input[7] || word(12))
    throw Error('Invalid load header');
  const groups = [];
  let cursor = 16 + count * 16, previous = -1;
  if (cursor >= length) throw Error('Truncated load directory');
  for (let i = 0; i < count; ++i) {
    const at = 16 + i * 16;
    const index = word(at), size = word(at + 8), hot = word(at + 12);
    if (index <= previous || index >= input[7] || word(at + 4) !== cursor ||
        !size || size > 4096 || size > length - cursor)
      throw Error('Invalid load record');
    const [pc, start, end, loads] = input.subarray(input[1] + stride * index);
    const bytes = new Uint8Array(buffer, ptr + cursor, size).slice();
    if (!start || !matches(bytes, 0, [0x41, ...paddedZero]) || hot < 8 || hot >= size - 1 ||
        !matches(bytes, hot - 2, [4, 0x40]) || bytes.at(-1) !== 5)
      throw Error('Invalid guarded load prefix');
    groups.push({pc, start, end, loads, bytes, hot});
    previous = index;
    cursor += size;
  }
  if (cursor !== length) throw Error('Trailing load bytes');
  return groups;
}

// Insert the guard and fast arm, the original accesses in the else
// arm, then one end. The two insertions move different relocations.
function wrap(fragment, groups) {
  const extra = groups.reduce((n, group) => n + group.bytes.length + 1, 0);
  if (fragment.code.length + extra > 262144) return null;
  const code = new Uint8Array(fragment.code.length + extra);
  const relocs = fragment.relocs.map(r => {
    let offset = r.offset;
    for (const {start, end, bytes} of groups) {
      if (r.offset < start) break;
      offset += bytes.length + Number(r.offset >= end);
    }
    return {...r, offset};
  });
  const sites = [];
  let from = 0, at = 0;
  for (const {start, end, bytes, hot, pc, loads} of groups) {
    code.set(fragment.code.subarray(from, start), at);
    at += start - from;
    code.set(bytes, at);
    code.set(heapImmediate(fragment.heapBases[0]), at + 1);
    relocs.push({kind:'heap', name:'ram_base', form:'const', offset:at + 1});
    sites.push({pc, loads, start:at, hot:at + hot, fallback:at + bytes.length,
      end:at + bytes.length + end - start + 1});
    at += bytes.length;
    code.set(fragment.code.subarray(start, end), at);
    at += end - start;
    code[at++] = 0x0b;
    from = end;
  }
  code.set(fragment.code.subarray(from), at);
  return {fragment:{...fragment, code, relocs}, sites};
}

// Only the checked batch may move a selected interval. Follow the first
// RAM relocation to its new offset and require the entire interval and
// all embedded relocations to have moved together, with no other edits.
// finalOwner verifies the identity and order of the relocation records.
function rebase(fragment,final,groups,slots) {
  const moved = [];
  let last = 0;
  for (const group of groups) {
    const row = fragment.entries.indexOf(group.pc)*stride;
    const anchor = fragment.relocs.findIndex(r => r.kind === 'heap' && r.offset === slots[row+8]);
    if (anchor < 0) return null;
    const shift = final.relocs[anchor].offset-fragment.relocs[anchor].offset;
    const start = group.start+shift, end = group.end+shift;
    if (start <= last || end >= final.code.length ||
        !matches(final.code,start,fragment.code.subarray(group.start,group.end))) return null;
    for (const [i,r] of fragment.relocs.entries()) {
      const width = r.kind === 'hint' ? 1 : 5;
      const offset = final.relocs[i].offset;
      const before = r.offset+width > group.start && r.offset < group.end;
      const after = offset+width > start && offset < end;
      if (before !== after || (before && (offset !== r.offset+shift ||
          offset < start || offset+width > end))) return null;
    }
    last = end;
    moved.push({...group,start,end});
  }
  return moved;
}

export function loadGroupScanner(census) {
  return transfer(census, 'census', 'sites', 'expression_loads_v1', 1, (buffer, ptr, pairs) => {
    if (pairs % 8 || pairs > 8 * 64) throw Error('Invalid load slots');
    return new Uint32Array(buffer, ptr, pairs * 2).slice();
  });
}

// Layout control for one checked wrap. Keep the signed RAM immediate at
// its relocation, consume it without writing a local and fall through to
// the unchanged accesses. Never touch either input or shift a code byte.
export function padLoadGroup({fragment,sites}, original) {
  if (sites.length !== 1) throw Error('Expected one padded load group');
  const {code,relocs,heapBases} = fragment;
  const {start,hot,fallback,end} = sites[0];
  const prefix = code.length - original.code.length - 1;
  if (![start,hot,fallback,end].every(Number.isSafeInteger) ||
      start <= 0 || start + 8 >= hot - 3 || hot + 7 >= fallback - 1 ||
      fallback >= end - 1 || end >= code.length || prefix > 4096 || fallback !== start + prefix ||
      !matches(code,start,[0x41,...heapImmediate(heapBases[0]),0x21,1]) ||
      !matches(code,hot - 3,[0x4d,4,0x40,0x20,1,0x20,3,0x6a,0x21,1]) ||
      code[fallback - 1] !== 5 || code[end - 1] !== 0x0b ||
      !matches(code,0,original.code.subarray(0,start)) ||
      !matches(code,fallback,original.code.subarray(start,end - prefix - 1)) ||
      !matches(code,end,original.code.subarray(end - prefix - 1)))
    throw Error('Invalid padded load interval');
  // wrap appends exactly one record. Check whole immediate widths, including
  // an immediate that starts outside the prefix but would straddle it.
  const ram = relocs.at(-1);
  if (relocs.length !== original.relocs.length + 1 || ram.kind !== 'heap' ||
      ram.name !== 'ram_base' || ram.form !== 'const' || ram.offset !== start + 1)
    throw Error('Invalid padded load heap');
  for (let i = 0; i < original.relocs.length; ++i) {
    const {offset,kind} = relocs[i];
    const stop = offset + (kind === 'hint' ? 1 : 5);
    if (!Number.isSafeInteger(offset) || offset < 0 || stop > code.length ||
        (offset < fallback && stop > start) || (offset < end && stop > end - 1))
      throw Error('Overlapping padded load relocation');
  }
  const padded = new Uint8Array(code);
  padded[start + 6] = 0x1a; // drop
  padded.fill(0x01,start + 7,fallback); // nop through else
  padded[end - 1] = 0x01;
  return {...fragment,code:padded};
}

// One public start per selected owner. Count entry to the guard, entry
// and completion of the fast arm, fallback, helper calls on that fallback
// and arrival at the unchanged suffix. The last counter includes both
// arms and says nothing about the rest of the block.
export function markLoadGroup({fragment,sites},address,instrumentSites) {
  if (sites.length !== 1 || !Number.isSafeInteger(address) || address <= 0 ||
      address%8 || address+48 > 0x100000000) throw Error('Invalid load counter range');
  const {start,hot,fallback,end,loads} = sites[0];
  const probes = [{offset:start,address},{offset:hot,address:address+8},
    {offset:fallback-1,address:address+16},{offset:fallback,address:address+24}];
  for (const r of fragment.relocs) {
    if (r.offset <= fallback || r.offset >= end || r.kind !== 'import') continue;
    if (r.name !== 'read_u32' || fragment.code[r.offset-1] !== 0x10)
      throw Error('Unexpected load helper');
    probes.push({offset:r.offset-1,address:address+32});
  }
  if (probes.length !== 4+loads || fragment.code[fallback-1] !== 5 || fragment.code[end-1] !== 11)
    throw Error('Invalid marked load group');
  probes.push({offset:end,address:address+40});
  return instrumentSites({...fragment,sites:probes.sort((a,b) => a.offset-b.offset)});
}

export function loadGroupBinder(census, analysis, host, selectedPc) {
  const scan = loadGroupScanner(census);
  const emit = transfer(analysis, 'analysis', 'publish', 'expression_loads_v1', 8, readGroups);
  return fragmentBinder({...host, source:true}, (fragment, packet, words, args, handoff) => {
    const slots = scan(fragment.code, fragment.code.length);
    if (!checkedSlots(fragment, slots)) return null;
    const input = new Uint32Array(packet.length + slots.length + words.length);
    input.set(packet);
    input.set(slots, packet.length);
    input.set(words, packet.length + slots.length);
    const emitted = emit(input, ...args, fragment.entries.length, words.length);
    if (!emitted) return null;
    const groups = selectedPc === undefined ? emitted : emitted.filter(g => g.pc === selectedPc);
    if (!groups.length) return null;
    const {final,current} = handoff();
    const edits = final === fragment ? groups : rebase(fragment,final,groups,slots);
    const output = edits && wrap(final,edits);
    return current() ? output : null;
  });
}
