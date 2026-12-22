// SPDX-License-Identifier: GPL-2.0-or-later
// Require the exact optional instructions used by the new region body.
// The mask only selects lanes 0..3. The scalar fallback is always valid.
export function supportsSwap() {
  return WebAssembly.validate(Uint8Array.of(
    0,97,115,109,1,0,0,0, 1,5,1,96,0,1,127, 3,2,1,0, 5,3,1,0,1,
    10,22,1,20,0, 65,0,253,92,0,0, 65,131,132,4,253,17, 253,128,2,253,27,0,11));
}

export function validSwapSize(saved, swaps, changed) {
  return [saved, swaps, changed].every(Number.isSafeInteger) && changed > 0 &&
    swaps >= 2 * changed && saved === swaps * 7 - changed * 10;
}

const scalar = [0x28,0,0,0x21,2,0x20,2,0x41,8,0x77,0x41,0xff,0x81,0xfc,7,0x71,
  0x20,2,0x41,8,0x78,0x41,0x80,0xfe,0x83,0x78,0x71,0x72];
const at = (bytes, offset, pattern) => pattern.every((v, i) => bytes[offset + i] === v);
const reversal = scalar.slice(5);

// Two new locals precede the expression, and the mask is initialized
// once before the dispatch loop. Offsets can move both ways. Compare
// each original byte outside the edits and account for every relocation.
export function checkSwaps(code, bytes, swaps, probe, order, relocs, offsets, pass = 'swap') {
  const sites = pass === 'swap' ? undefined : {loads:[], others:[]};
  const other = pass === 'endian_other' || pass === 'endian_both';
  const k = 63 + code[17];
  if (code[0] !== 9 || bytes[0] !== 10 || (k !== 65 && k !== 66) ||
      !at(bytes, 1, code.subarray(1, 19)) || !at(bytes, 19, [2,0x7b]))
    throw Error('Invalid swap locals');
  const setup = [0x41,0x83,0x84,4,0xfd,0x11,0x21,k];
  const load = [0xfd,0x5c,0,0,0x22,k+1,0xfd,0x1b,0,0x21,2,0x20,k+1,
    0x20,k,0xfd,0x80,2,0xfd,0x1b,0];
  const splat = other && [0x20,2,0xfd,0x11,0x20,k,0xfd,0x80,2,0xfd,0x1b,0];
  let i = 19, out = 21, count = 0, site = 0, initialized = false;
  while (i < code.length) {
    // The first local.get is common to the scalar and SIMD templates.
    if (other && code[i] === 0x20 && bytes[out + 2] === 0xfd && at(code, i, reversal)) {
      if (!initialized || (!count && probe !== out) || !at(bytes, out, splat))
        throw Error('Invalid standalone swap');
      sites.others.push(out);
      ++count;
      i += reversal.length;
      out += splat.length;
      continue;
    }
    if (code[i] !== bytes[out]) {
      if (!initialized) {
        if (!at(code, i, [2,0x40,3,0x40,2,0x40]) || !at(bytes, out, setup))
          throw Error('Invalid swap mask');
        initialized = true;
        out += setup.length;
        continue;
      }
      if (pass === 'endian_other' || (!count && probe !== out) || !at(code, i, scalar) || !at(bytes, out, load))
        throw Error('Invalid swapped load');
      sites?.loads.push(out);
      ++count;
      i += scalar.length;
      out += load.length;
      continue;
    }
    while (site < order.length && relocs[order[site]].offset === i)
      if (offsets[site++] !== out) throw Error('Invalid swap relocation');
    ++i;
    ++out;
  }
  if (!initialized || count < 2 || count !== swaps || out !== bytes.length || site !== order.length)
    throw Error('Incomplete swapped loads');
  return sites;
}
