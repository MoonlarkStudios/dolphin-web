// SPDX-License-Identifier: GPL-2.0-or-later
// Private block census. The caller supplies original, post-claim ANA1
// occurrences. Only the final assembly receives the extra instructions.
import {transfer} from './expressions.js';

const capacity = (2 << 20) / 8;
// Four words per slot (continuation PC, depth-zero and nested counters,
// padding). Reserve the final word of the arena for the outbound target.
const tableStart = capacity - 4*(4096+1);
const slotOf = pc => tableStart + (pc & 0x3ffc);
const extras = 3; // Activation, dispatch miss and all explicit early returns.
const aligned = pc => Number.isInteger(pc) && pc > 0 && pc <= 0xffffffff && pc % 4 === 0;

function hasMemory({entry, entries}, ops, lengths) {
  if (!(ops instanceof Uint32Array) || !Array.isArray(lengths) || entries.length > 64 ||
      lengths.length !== entries.length || entry !== entries[0] ||
      new Set(entries).size !== entries.length) throw Error('Invalid multi-entry owner');
  const words = new Map();
  let at = 0, memory = false;
  for (const [i, start] of entries.entries()) {
    const n = lengths[i];
    if (!aligned(start) || start < entry || !Number.isInteger(n) || n < 1 || n > 264)
      throw Error('Invalid multi-entry block');
    for (let j = 0; j < n; ++j) {
      const pc = ops[at++], word = ops[at++];
      if (pc !== start + 4*j || (words.has(pc) && words.get(pc) !== word))
        throw Error('Changed multi-entry source');
      words.set(pc, word);
      const op = word >>> 26;
      if ((op >= 32 && op <= 57) || op === 60 || op === 61) memory = true;
    }
  }
  if (at !== ops.length) throw Error('Incomplete multi-entry source');
  return memory;
}

// The scanner returns positions in code order. Select counters by PC
// so that results always use the original analyzer order.
function bindSites({entries, code, relocs}, pairs, address, branch) {
  const indices = new Map(entries.map((pc, i) => [pc, extras+i]));
  const sites = [];
  const offsets = new Set();
  let last = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    const offset = pairs[i], tag = pairs[i+1];
    if (offset <= last || offset >= code.length || (i === 0) !== (tag === 1) ||
        (i + 2 === pairs.length) !== (tag === 2) || (tag === 1 && offset !== 19) ||
        (tag === 3 && code[offset] !== 0x0f))
      throw Error('Invalid multi-entry site');
    last = offset;
    let index = tag - 1;
    if (tag !== 1 && tag !== 2 && tag !== 3) {
      index = indices.get(tag);
      if (!indices.delete(tag)) throw Error('Unowned multi-entry site');
    }
    if (branch && offset === branch.end) {
      if (sites.at(-1).offset >= offset - 3) throw Error('Overlapping branch counters');
      sites.push({offset:offset-3, address:branch.address, nextPcAddress:branch.target});
      offsets.add(offset-3);
    }
    sites.push({offset, address:address + index*8});
    offsets.add(offset);
  }
  if (indices.size) throw Error('Missing multi-entry site');
  // A hint moves with its marked instruction. Padded immediates may
  // never be split or receive a probe in front of their first byte.
  for (const {offset, kind} of relocs) {
    const width = kind === 'hint' ? 1 : 5;
    if (!Number.isInteger(offset) || offset < 1 || offset + width > code.length)
      throw Error('Invalid multi-entry relocation');
    if (kind !== 'hint') for (let i = 0; i < width; ++i)
      if (offsets.has(offset+i)) throw Error('Overlapping multi-entry relocation');
  }
  return sites;
}

// Screen for the two-load comparison and conditional return. A separate
// offline join checks the complete source against the selected CPU ranks.
export function wordTarget({lengths, entries, ops}) {
  if (lengths.length !== 2 || lengths[0] !== 4 || lengths[1] !== 2 ||
      entries[1] !== entries[0] + 16 || ops.length !== 12) return false;
  const eq = (4 * (ops[5] >>> 23 & 7) + 2) << 16;
  return ops[1] >>> 26 === 32 && ops[3] >>> 26 === 32 &&
    (ops[5] & 0xfc6007ff) === 0x7c000040 &&
    [0x4c800020, 0x4d800020].includes(ops[7] ^ eq) &&
    ops[9] >>> 26 === 14 && ops[11] === 0x4e800020;
}

// The Rust scanner already checked branch depths and the budget and
// miss tails. Also pin the exact call depth load used by this probe.
function returningMiss(code, offset) {
  return [0x20,0,0x20,56,0x36,2,0, 0x20,0,0x20,56,0x36,2,4,
    0x20,0,0x20,58,0x36,2,0xf0,5, 0x20,63,0x20,0,0x28,2,0xa0,0x91,5]
    .every((byte,i) => code[offset+i] === byte);
}

// Require a linked CTR branch and its contiguous continuation. In the
// pinned two-block head, the second physical entry immediately follows
// the first block's end. Mark the taken dispatch after the budget test
// and the direct continuation check, before br 2 to the dispatch loop.
function branchEnd({entries, code}, ops, lengths, pairs) {
  if (entries.length !== 2 || entries[1] !== entries[0] + 4*lengths[0] ||
      ops[2*lengths[0]-1] !== 0x4e800421 || ops.at(-1) !== 0x4e800020) return 0;
  const suffix = [0x46, 0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 2, 0x0b];
  let first = false;
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i+1] === entries[0]) first = true;
    if (pairs[i+1] !== entries[1]) continue;
    const end = pairs[i];
    if (first && suffix.every((b,j) => code[end - suffix.length + j] === b)) return end;
  }
  return 0;
}

export function multiProbe(core, census, instrumentFragment) {
  const scan = transfer(census, 'census', 'sites', 'multi_entry_v1', 1, (buffer, ptr, pairs) => {
    if (pairs > 32768 || ptr % 4) throw Error('Invalid multi-entry table');
    return new Uint32Array(buffer, ptr, pairs*2).slice();
  });
  // Instrumented code can run until engine shutdown. Keep these counters
  // allocated even after both snapshots have been copied.
  const base = core._malloc(8*capacity) >>> 0;
  if (!base || base % 8 || base + capacity*8 > core.HEAPU8.byteLength)
    throw Error('Cannot allocate multi-entry counters');
  const view = () => new BigUint64Array(core.HEAPU8.buffer, base, capacity);
  view().fill(0n);
  const names = new Set(), bodies = [];
  const target = base + 8*(capacity - 1);
  let used = 0, blocks = 0, watched, sealed = false, failed = false, before, after;

  function insert(f, ops, name, lengths) {
    if (sealed) throw Error('Late multi-entry insertion');
    if (ops == null || f.entries.length < 2 || f.code.length > 262144) return f;
    if (!(f.code instanceof Uint8Array) || !Array.isArray(f.entries))
      throw Error('Invalid multi-entry fragment');
    if (!hasMemory(f, ops, lengths)) return f;
    if (typeof name !== 'string' || !/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) ||
        parseInt(name.slice(-8), 16) !== f.entry || names.has(name))
      throw Error('Invalid multi-entry name');
    names.add(name);
    const pairs = scan(f.code, f.code.length);
    if (!pairs) return f;
    const end = branchEnd(f, ops, lengths, pairs);
    const size = f.entries.length + extras + (end ? 2 : 0);
    if (used + size > tableStart) throw Error('Multi-entry counter capacity exceeded');
    // Dense return markers can exceed the installation queue when every
    // increment embeds an absolute address. Reuse one local per function.
    const counterBase = base + 8*used;
    const branch = end && {end, address:counterBase + 8*(size-2), target};
    const sites = bindSites(f, pairs, counterBase, branch);
    const returns = wordTarget({entries:f.entries, lengths, ops}) &&
      returningMiss(f.code, sites.at(-1).offset);
    if (returns) sites.at(-1).returnTable = base + 8*tableStart;
    const output = instrumentFragment({...f, sites}, {counterBase});
    bodies.push({name, entries:f.entries.slice(), lengths:lengths.slice(), ops:ops.slice(),
      start:used, size, linked:Boolean(end), returns});
    used += size;
    blocks += f.entries.length;
    return output;
  }

  function report() {
    if (!bodies.length) throw Error('Empty multi-entry probe');
    if (!sealed) {
      const targets = bodies.filter(wordTarget);
      if (targets.length === 1) {
        watched = targets[0].entries[0];
        Atomics.store(view(), capacity - 1, BigInt(watched));
        if (targets[0].returns) {
          const slots = new Map();
          for (const b of bodies) {
            if (!b.linked) continue;
            const slot = slotOf(b.entries[1]);
            slots.set(slot, slots.has(slot) ? null : b);
          }
          const counters = view();
          for (const [slot, owner] of slots) {
            if (!owner) continue;
            owner.slot = slot;
            Atomics.store(counters,slot,BigInt(owner.entries[1]));
          }
        }
      }
      sealed = true;
    }
    return {mode:'hits', pass:'multi', bodies:bodies.length, blocks};
  }

  function snapshot() {
    report();
    if (after) throw Error('Duplicate multi-entry snapshot');
    const counters = view(), values = new Float64Array(capacity);
    let sum = 0;
    function read(i) {
      const value = Number(Atomics.load(counters,i));
      if (!Number.isSafeInteger(value) || (before && value < before[i]))
        throw Error('Invalid multi-entry counter');
      values[i] = value;
      return value;
    }
    for (const {start, entries, size, slot} of bodies) {
      if (slot !== undefined) {
        read(slot+1);
        read(slot+2);
      }
      for (let i = start; i < start + size; ++i) {
        const value = read(i);
        if (i >= start + extras && i < start + extras + entries.length) sum += value;
      }
    }
    if (!Number.isSafeInteger(sum)) throw Error('Multi-entry visit overflow');
    if (!before) before = values;
    else after = values;
    return sum;
  }

  function results(start, count) {
    if (!after || !Number.isInteger(start) || start < 0 || start >= bodies.length ||
        !Number.isInteger(count) || count < 1 || count > 64)
      throw Error('Invalid multi-entry page');
    const delta = i => after[i] - before[i];
    return bodies.slice(start, start + count).map(({name, entries, lengths, ops, start:at, size, linked, slot}) => {
      return {name, entries:entries.slice(), lengths:lengths.slice(),
        ...(linked && watched && {branch:{watched, other:delta(at+size-2), matched:delta(at+size-1)}}),
        ...(slot !== undefined && {returned:{flat:delta(slot+1),nested:delta(slot+2)}}),
        ops:Array.from({length:ops.length/2}, (_, i) => [ops[2*i], ops[2*i+1]]),
        hits:entries.map((_, i) => delta(at+extras+i)), activations:delta(at),
        misses:delta(at+1), early:delta(at+2)};
    });
  }

  // An optimizer can retry a failed assembly. Do not publish a partial run.
  function checked(fn) {
    return (...args) => {
      if (failed) throw Error('Incomplete multi-entry probe');
      try { return fn(...args); } catch (error) { failed = true; throw error; }
    };
  }
  return {insert:checked(insert), report:checked(report), snapshot:checked(snapshot), results:checked(results)};
}
