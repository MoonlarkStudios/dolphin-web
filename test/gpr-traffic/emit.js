// SPDX-License-Identifier: GPL-2.0-or-later
// Copy the translator's site table now. The next translation reuses it.
// The worker requests at most 64 blocks, each with at most one marked edge.
export function readSites(core) {
  const ptr = core._DolphinGuestGprSites() >>> 0;
  const heap = core.HEAPU8.buffer;
  if (!ptr || ptr % 4) throw Error('Missing GPR counter table');
  const n = new Uint32Array(heap, ptr, 1)[0];
  if (!n || n > 128) throw Error('Invalid GPR site count');
  const words = new Uint32Array(heap, ptr + 4, n * 3);
  const sites = [];
  for (let i = 0; i < words.length; i += 3) {
    const offset = words[i], address = words[i + 1], edge = words[i + 2];
    if (!address || address % 8 || address + 8 > heap.byteLength || edge > 1)
      throw Error('Invalid GPR counter');
    sites.push({offset, address, edge});
  }
  return sites;
}

function displacement(address, base) {
  if (!Number.isInteger(address) || address < base || address > 0xffff_ffff || address % 8)
    throw Error('Invalid GPR counter address');
  address -= base;
  const bytes = [];
  do {
    bytes.push((address & 127) | (address > 127 ? 128 : 0));
    address >>>= 7;
  } while (address);
  return bytes;
}

// Use unsigned memory offsets. The CPU is the only writer in the live module.
export function increment({address, edge, returning, nextPcAddress, returnTable}, base, pointer) {
  const bytes = displacement(address, base);
  const hit = [...pointer, ...pointer, 0x29, 3, ...bytes, 0x42, 1, 0x7c, 0x37, 3, ...bytes];
  if (returnTable !== undefined) {
    if (returning || edge || nextPcAddress !== undefined) throw Error('Conflicting counter guards');
    // A return-marked miss has its destination in local 56. Use the
    // low 12 word bits to select a 32-byte slot. Compare all 32 bits
    // before charging it. Even an unobserved destination may alias.
    const slot = [...pointer, 0x20,56, 0x41,0xfc,0xff,0, 0x71, 0x41,3,0x74, 0x6a];
    const key = displacement(returnTable,base);
    const flat = increment({address:returnTable+8},base,slot);
    const nested = increment({address:returnTable+16},base,slot);
    return [...hit, 0x20,63, 0x04,0x40,
      0x20,56, 0x41,0, 0x47, 0x20,56, ...slot, 0x28,2,...key, 0x46, 0x71, 0x04,0x40,
      0x20,0, 0x28,2,0xa0,0x91,5, 0x04,0x40, ...nested, 0x05, ...flat, 0x0b, 0x0b, 0x0b];
  }
  // After a charged indirect branch, local 56 contains the next PC.
  // Increment exactly one of two adjacent bins (other, matched).
  if (nextPcAddress !== undefined) {
    if (returning || edge) throw Error('Conflicting counter guards');
    const target = displacement(nextPcAddress, base);
    const matched = increment({address:address+8}, base, pointer);
    return [0x20, 56, ...pointer, 0x28, 2, ...target, 0x46, 0x04, 0x40,
      ...matched, 0x05, ...hit, 0x0b];
  }
  // The call census samples the pinned returning flag only at the
  // dispatch head, its FP refusal and its miss, never at a direct entry.
  if (returning) {
    if (edge) throw Error('Conflicting counter guards');
    return [0x20, 63, 0x04, 0x40, ...hit, 0x0b];
  }
  // Consume the predicate of br_if, increment on its true path, then
  // leave the same truth value and control depth for the original branch.
  return edge ? [0x04, 0x7f, ...hit, 0x41, 1, 0x05, 0x41, 0, 0x0b] : hit;
}

// Dense histograms can otherwise exceed the installation queue limit.
// Append an i32 to the pinned dispatch frame. With one parameter and
// the first eight groups of locals, the last group starts at slot 63.
function counterFrame(code, first, base) {
  const prefix = [9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b];
  if (!prefix.every((byte, i) => code[i] === byte) || ![2, 3].includes(code[17]) ||
      code[18] !== 0x7f || first?.offset !== 19 || first.address !== base || first.returning ||
      !Number.isInteger(base) || base <= 0 || base > 0xffff_ffff || base % 8)
    throw Error('Invalid GPR counter frame');
  const index = 63 + code[17];
  // Fixed-width signed LEB for i32.const, including high heap addresses.
  const init = [0x41, 128 | (base & 127), 128 | (base >>> 7 & 127),
    128 | (base >>> 14 & 127), 128 | (base >>> 21 & 127), (base >> 28) & 127, 0x21, index];
  return {base, init, pointer:[0x20, index]};
}

// Called only after continuation selection and entry ownership are final.
// The assembler and the production queue see the full instrumented size.
export function instrumentFragment(input, {counterBase, emit} = {}) {
  if (input.sites?.[0]?.edge) throw Error('Missing GPR entry site');
  if (counterBase === undefined) return instrumentSites(input, {emit});
  const frame = counterFrame(input.code, input.sites?.[0], counterBase);
  const result = instrumentSites(input, {...frame, emit});
  ++result.code[17];
  return result;
}

// An independent branch probe can count a taken edge without an entry bin.
export function instrumentSites({code, relocs, sites, ...rest},
    {base = 0, pointer = [0x41, 0], init, emit = increment} = {}) {
  if (!sites?.length) throw Error('Missing GPR entry site');
  const inserts = sites.map(site => emit(site, base, pointer));
  if (init) inserts[0] = [...init, ...inserts[0]];
  const size = code.length + inserts.reduce((n, bytes) => n + bytes.length, 0);
  if (size > 1 << 20) throw Error('Instrumented GPR fragment exceeds the translator limit');
  const output = new Uint8Array(size);
  let start = 0, added = 0;
  for (const [i, {offset, edge}] of sites.entries()) {
    if (offset <= start || offset >= code.length || (edge && code[offset] !== 0x0d))
      throw Error('Invalid GPR insertion point');
    output.set(code.subarray(start, offset), start + added);
    output.set(inserts[i], offset + added);
    start = offset;
    added += inserts[i].length;
  }
  output.set(code.subarray(start), start + added);
  const moved = relocs.map(r => {
    let offset = r.offset;
    for (let i = 0; i < sites.length && sites[i].offset <= r.offset; ++i) offset += inserts[i].length;
    return {...r, offset};
  });
  return {...rest, code:output, relocs:moved};
}
