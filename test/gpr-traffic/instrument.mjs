// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

// Only the pinned translator's two-block ADDI/BC, ADDI/B fixture. Skip
// immediates (including padded relocation slots) before looking for accesses.
// Reject unfamiliar instructions rather than drifting into operand bytes.
function decode(code) {
  assert.ok(code instanceof Uint8Array && code.length <= 1024, 'Expected a small Wasm body');
  let at = 0;
  function byte() {
    assert.ok(at < code.length, 'Truncated Wasm operand');
    return code[at++];
  }
  function leb(signed = false) {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const b = byte();
      if (shift === 28 && (signed ? b > 7 && b < 120 : b > 15)) throw Error('Invalid Wasm LEB');
      value |= (b & 127) << shift;
      if (b < 128) return value >>> 0;
    }
    throw Error('Long Wasm LEB');
  }
  for (let n = leb(); n; --n) {
    leb();
    assert.ok([0x7f, 0x7e, 0x7c, 0x7b].includes(byte()), 'Unexpected Wasm local type');
  }
  const ops = [];
  while (at < code.length) {
    const start = at;
    const op = byte();
    let arg;
    if ([0x02, 0x03, 0x04].includes(op)) assert.equal(byte(), 0x40, 'Expected empty block type');
    else if ([0x0c, 0x0d, 0x12, 0x20, 0x21, 0x22].includes(op)) arg = leb();
    else if (op === 0x0e) {
      for (let n = leb(); n >= 0; --n) leb(); // br_table includes a default
    } else if (op === 0x28 || op === 0x36 || op === 0x2d) {
      assert.equal(leb(), op === 0x2d ? 0 : 2, 'Unexpected memory alignment');
      arg = leb();
    } else if (op === 0x41) leb(true);
    else if (![0x01, 0x05, 0x0b, 0x0f, 0x1a, 0x45, 0x46, 0x47, 0x4c, 0x6a, 0x6b, 0x71, 0x72, 0x76, 0x78].includes(op))
      throw Error('Unsupported Wasm instruction in GPR fixture');
    ops.push({op, arg, start, end:at});
  }
  assert.equal(ops.at(-1)?.op, 0x0b, 'Unterminated Wasm body');
  return ops;
}

function sitesFor({entry, entries, code, relocs}, words, inputsOnly = false) {
  assert.deepEqual(entries, [entry, entry + 8]);
  assert.deepEqual(Array.from(words, word => word >>> 26), [14, 16, 14, 18]);
  assert.ok([4, 12].includes(words[1] >>> 21 & 31) && !(words[1] & 3) && !(words[3] & 3));
  const external = offset => offset < 0 || offset >= 16;
  assert.ok(external(4 + (words[1] << 16 >> 16)) && external(12 + (words[3] << 6 >> 6)));
  const ops = decode(code);
  for (const {offset, kind} of relocs) {
    const hint = kind === 'hint';
    assert.ok(hint || kind === 'jump' || kind === 'dispatch', 'Unexpected GPR fixture relocation');
    assert.ok(ops.some(({start, op}) => hint ? start === offset && [0x04, 0x0d].includes(op) :
      start + 1 === offset && op === 0x12), 'Invalid relocation boundary');
  }
  // The pinned PowerPCState starts its 32 GPRs at byte 20. Each cached
  // register maps to local 8 + r. The frame's PC and budget use other slots.
  const sites = [];
  for (const [i, {op, arg, end}] of ops.entries()) {
    if (![0x28, 0x36].includes(op) || arg < 20 || arg >= 20 + 4 * 32) continue;
    const reg = (arg - 20) / 4;
    const load = op === 0x28;
    const base = ops[i - (load ? 1 : 2)];
    const local = ops[i + (load ? 1 : -1)];
    assert.ok(base?.op === 0x20 && base.arg === 0 && local?.op === (load ? 0x21 : 0x20) &&
      local.arg === 8 + reg, 'Unexpected GPR access');
    sites.push({reg, load, start:base.start, end:load ? local.end : end});
  }
  // Require every prologue and flush before attributing sites to blocks.
  // Check the rewritten control independently against the decoded bytes.
  const expected = [];
  for (const word of [words[0], words[2]]) {
    const dst = word >>> 21 & 31, src = word >>> 16 & 31;
    const regs = src ? [src] : [];
    if (!inputsOnly && !regs.includes(dst)) regs.push(dst);
    regs.sort((a,b) => a - b);
    for (const reg of regs) expected.push({reg, load:true});
    expected.push({reg:dst, load:false});
  }
  assert.deepEqual(sites.map(({reg, load}) => ({reg, load})), expected);
  return sites;
}

// Isolate the effect of loading only actual inputs in the C++ output.
// In these two ADDI blocks a destination with no input use is overwritten
// unconditionally. Nops keep every relocation and hint at its original
// position. Never generalize this to a block with side exits or helpers.
function omitOutputLoads(fragment, sites, words) {
  const bytes = Uint8Array.from(fragment.code);
  let block = 0;
  for (const site of sites) {
    const input = words[block * 2] >>> 16 & 31;
    if (!site.load) {
      ++block;
    } else if (!input || input !== site.reg) {
      bytes.fill(0x01, site.start, site.end);
    }
  }
  return {...fragment, code:bytes};
}

// Insert an i32 increment after each completed access. Use a zero base
// and an unsigned memory offset into a private allocation.
function increment(offset) {
  const bytes = [];
  do {
    bytes.push((offset & 127) | (offset > 127 ? 128 : 0));
    offset >>>= 7;
  } while (offset);
  return [0x41, 0, 0x41, 0, 0x28, 2, ...bytes, 0x41, 1, 0x6a, 0x36, 2, ...bytes];
}

// For the isolated interpreter oracle only. Never install these bodies
// for gameplay or call a compiled handle after closing its counters.
export function instrument({module}, fragment, words, {inputsOnly = false} = {}) {
  const all = sitesFor(fragment, words);
  const plain = inputsOnly ? omitOutputLoads(fragment, all, words) : fragment;
  const sites = inputsOnly ? sitesFor(plain, words, true) : all;
  const ptr = module._malloc(4 * sites.length);
  assert.ok(ptr, 'Cannot allocate GPR counters');
  let counters = new Uint32Array(module.HEAPU8.buffer, ptr, sites.length);
  counters.fill(0);
  const code = [], relocs = fragment.relocs.map(r => ({...r}));
  let start = 0;
  for (const [i, site] of sites.entries()) {
    const extra = increment(ptr + 4 * i);
    code.push(...plain.code.subarray(start, site.end), ...extra);
    start = site.end;
    for (const [j, r] of fragment.relocs.entries()) if (r.offset >= start) relocs[j].offset += extra.length;
  }
  code.push(...plain.code.subarray(start));
  const split = sites.findIndex(site => !site.load) + 1;
  const input = words[2] >>> 16 & 31;
  function read() {
    const loads = [], stores = [], matches = [];
    for (const [i, {reg, load}] of sites.entries()) {
      const count = counters[i];
      assert.ok(count <= 1 && count === counters[i < split ? 0 : split], 'Incomplete or repeated block');
      if (!count) continue;
      (load ? loads : stores).push(reg);
      // ADDI with RA=0 reads zero. A reload for its output alone is not
      // a register dependency, even if it overlaps the previous flush.
      if (load && i >= split && input && reg === input && stores[0] === reg)
        matches.push(reg);
    }
    return {loads, stores, matches};
  }
  return {
    plain,
    fragment:{...fragment, code:Uint8Array.from(code), relocs},
    reset() { counters.fill(0); },
    read,
    close() {
      if (counters) module._free(ptr);
      counters = null;
    }
  };
}
