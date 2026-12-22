// SPDX-License-Identifier: GPL-2.0-or-later
// A separate diagnostic counts both outcomes of Rust's entry predicate.
// Original instructions execute on either outcome.
import {transfer} from './expressions.js';

export function bindGuard(module) {
  const emit = transfer(module, 'guard', 'publish', 'paired_guard_v1', 1, (buffer, ptr, size, input) => {
    if (size <= 4 || size > 4096) throw Error('Invalid paired predicate length');
    const data = new Uint8Array(buffer, ptr, size);
    const [accesses, ranges, paired, arithmetic] = data;
    if (!ranges || !paired || paired > accesses || ranges > accesses || ranges > 32 ||
        accesses + arithmetic >= input.length)
      throw Error('Invalid paired predicate counts');
    return {accesses, ranges, paired, arithmetic, bytes:data.slice(4)};
  });
  return words => {
    if ((!Array.isArray(words) && !(words instanceof Uint32Array)) ||
        !words.length || words.length > 256) return null;
    for (const word of words)
      if (!Number.isInteger(word) || word < 0 || word > 0xffffffff) return null;
    return emit(Uint32Array.from(words), words.length);
  };
}

// A sole block site lies after dispatch and the FP gate. Keep all original
// instruction bytes, including the code for the slow helper paths.
export function mark(fragment, offset, guard, address, increment) {
  const {code, relocs} = fragment;
  if (!Number.isInteger(offset) || offset < 19 || offset >= code.length ||
      relocs.some(r => r.offset < offset && r.offset + (r.kind === 'hint' ? 1 : 5) > offset))
    throw Error('Invalid paired insertion site');
  const hit = place => increment({address:place}, 0, [0x41, 0]);
  const probe = [...guard, 0x04, 0x40, ...hit(address), 0x05, ...hit(address+8), 0x0b];
  const output = new Uint8Array(code.length + probe.length);
  output.set(code.subarray(0, offset));
  output.set(probe, offset);
  output.set(code.subarray(offset), offset + probe.length);
  return {...fragment, code:output, relocs:relocs.map(r =>
    ({...r, offset:r.offset < offset ? r.offset : r.offset + probe.length}))};
}

export function pairedProbe(core, module, census, increment) {
  const compile = bindGuard(module);
  const scan = transfer(census, 'census', 'sites', 'census_v1', 1, (buffer, ptr, pairs, code) => {
    if (pairs > 32768) throw Error('Too many census sites');
    const table = new Uint32Array(buffer, ptr, pairs*2);
    let at = 0, last = 0;
    for (let i = 0; i < pairs; ++i) {
      const offset = table[2*i], bin = table[2*i+1];
      if (offset <= last || offset >= code.length || bin >= 12 || (i === 0) !== (bin === 0))
        throw Error('Invalid paired census site');
      last = offset;
      if (bin !== 2) continue;
      if (at) throw Error('Expected a single dispatch label');
      at = offset;
    }
    if (!at) throw Error('Missing paired dispatch label');
    return at;
  });
  const limit = 4096, base = core._malloc(limit*16) >>> 0;
  if (!base || base % 8) throw Error('No paired counters');
  const counters = () => new BigUint64Array(core.HEAPU8.buffer, base, limit*2);
  counters().fill(0n);
  let before, after, failed = false;
  const bodies = [];
  const used = new Set();
  function insert(f, ops, name) {
    if (!ops || f.entries.length !== 1) return f;
    const words = [];
    for (let i = 0; i < ops.length; i += 2) {
      if (ops[i] !== f.entry + i*2) return f;
      words.push(ops[i+1]);
    }
    const plan = compile(words);
    if (!plan) return f;
    const offset = scan(f.code, f.code.length);
    if (!offset) return f;
    if (used.has(name) || bodies.length >= limit || before) throw Error('Bad paired counter assignment');
    used.add(name);
    const out = mark(f, offset, plan.bytes, base + bodies.length*16, increment);
    bodies.push({name, words});
    return out;
  }
  function valid() {
    if (failed || !bodies.length) throw Error('Incomplete paired probes');
  }
  return {
    insert(...args) {
      try { return insert(...args); } catch (error) { failed = true; throw error; }
    },
    report() {
      valid();
      return {mode:'hits', pass:'paired', bodies:bodies.length};
    },
    snapshot() {
      valid();
      if (after) throw Error('Duplicate paired snapshot');
      const view = counters();
      const values = Array.from({length:2*bodies.length}, (_, i) => Number(Atomics.load(view, i)));
      const sum = values.reduce((n, value) => n + value, 0);
      if (!Number.isSafeInteger(sum)) throw Error('Paired counter overflow');
      if (!before) before = values;
      else after = values;
      return sum;
    },
    results() {
      valid();
      if (!after || after.some((value, i) => value < before[i])) throw Error('Invalid paired window');
      const delta = i => after[i] - before[i];
      return bodies.map((body, i) => ({...body, passed:delta(i*2), failed:delta(i*2+1)}));
    }
  };
}
