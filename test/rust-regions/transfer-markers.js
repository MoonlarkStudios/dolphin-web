// SPDX-License-Identifier: GPL-2.0-or-later
// One CPU writes the counters. Each insertion preserves the operand stack
// and closes its own controls before the original instruction.
function uleb(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw Error('Invalid transfer address');
  const bytes = [];
  do {
    bytes.push(n & 127 | (n >= 128 ? 128 : 0));
    n >>>= 7;
  } while (n);
  return bytes;
}

function constant(n) {
  return [0x41, 128 | n & 127, 128 | n >>> 7 & 127, 128 | n >>> 14 & 127,
    128 | n >>> 21 & 127, n >> 28 & 127];
}

const get = i => [0x20, i];
const load = offset => [0x28, 2, ...uleb(offset)];
const store = offset => [0x36, 2, ...uleb(offset)];

export function transferMarkers(pending, increment, channels) {
  // The pending slot belongs to the site probe. The three additional
  // counter pairs count all stub visits, even from unrecognized sites.
  let counters;
  if (channels !== undefined) {
    const used = new Set();
    function reserve(at) {
      if (!Number.isInteger(at) || at <= 0 || at % 8 || at + 8 > 0x1_0000_0000 || used.has(at))
        throw Error('Invalid transfer counters');
      used.add(at);
    }
    reserve(pending);
    counters = new Map();
    for (const kind of ['dispatch','jump','call']) {
      const address = channels?.[kind];
      reserve(address);
      reserve(address+8);
      const hit = offset => increment({address:address+offset}, 0, [0x41,0]);
      counters.set(kind, [...get(1), 4,0x40, ...hit(0), 5, ...hit(8), 0x0b]);
    }
  }

  function emit(site, base, pointer) {
    const {address, depth, external, indirect} = site;
    const hit = at => increment({address:at}, base, pointer);
    if (indirect) {
      // The first two distinct destinations have exact counters. Other
      // destinations share a residual bin. An empty key is 1, impossible
      // for the aligned NPC. The original branch has already paid cycles.
      const pc = get(56);
      function match(slot, fallback) {
        const offset = 8 + slot - base;
        const key = [...pointer, ...load(offset)];
        return [...key, 0x41, 1, 0x46, 4, 0x40, ...pointer, ...pc, ...store(offset), 0x0b,
          ...key, ...pc, 0x46, 4, 0x40, ...hit(slot), 5, ...fallback, 0x0b];
      }
      return match(address, match(address+16, hit(address+32)));
    }
    if (depth === undefined) return increment(site, base, pointer);
    // This is after the depth increment, before the normal Wasm call.
    // The original state argument remains on the stack throughout.
    const key = external ? [0x41, 0, ...constant(address+16), ...store(pending)] : [];
    return [...get(0), ...load(depth), 0x41, 1, 0x4b, 4, 0x40,
      ...hit(address+8), 5, ...hit(address), 0x0b, ...key];
  }

  function stub(original, chain, kind) {
    const expected = [1,1,127,32,0,16,chain,34,1,4,64,32,0,32,1,19,0,0,11,65,0,11];
    if (!Number.isInteger(chain) || chain < 0 || chain >= 128 ||
        original.length !== expected.length || expected.some((b,i) => b !== original[i]))
      throw Error('Unexpected transfer stub');
    if (counters ? !counters.has(kind) : kind !== undefined) throw Error('Unexpected transfer channel');
    const count = counters?.get(kind) ?? [];
    // local.tee 1 leaves the handle on the stack for the original if.
    // Only the call channel can carry a site marker in the split probe.
    if (counters && kind !== 'call')
      return Uint8Array.from([...original.slice(0,9), ...count, ...original.slice(9)]);
    // The assembler resolves every marked external call to this stub.
    // Consume its pending pointer before the original helper and clear it
    // before there can be any further transfers. Unmarked exits ignore it.
    const key = get(2);
    const hit = at => increment({address:at}, 0, key);
    return Uint8Array.from([1,2,127,
      0x41,0, ...load(pending), 0x21,2, 0x41,0, 0x41,0, ...store(pending),
      ...original.slice(3,9), ...count, ...key, 4,0x40,
      ...get(1), 4,0x40, ...hit(0), 5, ...hit(8), 0x0b, 0x0b, ...original.slice(9)]);
  }
  return {emit, stub};
}
