// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;
const alias = 0xc010_0000;
const unmapped = 0x0010_0000;

// Each lwz has a pair of counters, one on the vector load and one on
// read_u32. Derive both addresses from assembler sites, never an opcode
// search. Narrow reads in the same fragment have their own helpers.
function instrument(fragment, probe, address) {
  const {code, relocs} = fragment;
  const sites = [];
  const key = 63 + code[17], temp = key + 1;
  const ordered = relocs.toSorted((a, b) => a.offset - b.offset);
  const calls = ordered.filter(r => r.kind === 'import' && r.name === 'read_u32');
  let i = 0;
  for (const r of ordered) {
    if (r.kind !== 'heap') continue;
    const at = r.offset + 8; // padded base, local.get 3, i32.add
    if (code[at] !== 0xfd) continue;
    assert.deepEqual([...code.slice(at, at + 21)], [
      0xfd, 0x5c, 0, 0, 0x22, temp, 0xfd, 0x1b, 0, 0x21, 2, 0x20, temp,
      0x20, key, 0xfd, 0x80, 2, 0xfd, 0x1b, 0
    ]);
    const call = calls[i].offset - 1;
    assert.ok(at < call && code[call] === 0x10);
    sites.push({offset:at, address:address + 16 * i, edge:false},
      {offset:call, address:address + 16 * i + 8, edge:false});
    ++i;
  }
  assert.equal(i, calls.length);
  assert.ok(i >= 2 && i <= 3);
  assert.equal(sites[0].offset, probe);
  return instrumentSites({...fragment, sites});
}

export function checkSwap({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'swap');
  const address = core.module._malloc(48) >>> 0;
  assert.ok(address && address % 8 === 0);
  const marked = new RegionLowering(module, (f, at) => instrument(f, at, address), 'swap');
  const input = new Uint32Array(248);
  input[3] = scratch;
  input[7] = alias + 4;
  input[8] = scratch + 16;
  input[37] = 0x2032;
  input.set([0x7fff8001, 0, 0xffffffff, 0x01234567, 0x08001080, 0x98badcfe], 176);
  const bytes = new DataView(input.buffer, 176 * 4, 256);
  let cases = 0, direct = 0, helpers = 0;

  function compile(name, words, swaps = 2) {
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source, name);
    const original = structuredClone(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.deepEqual(plain.report(), marked.report(), name);
    assert.equal(plain.report().swaps - before.swaps, swaps, name);
    assert.equal(candidate !== source, swaps > 0, name);
    assert.equal(counted !== source, swaps > 0, name);
    assert.deepEqual(candidate.entries, source.entries);
    assert.deepEqual(candidate.heapBases, source.heapBases);
    const targets = f => f.relocs.map(({offset, ...target}) => target);
    assert.deepEqual(targets(candidate), targets(source));
    const handles = [cppRegion(source), cppRegion(candidate), cppRegion(counted)];
    if (swaps) assert.equal(new Set(handles).size, 3, name);

    return (steps, counts, {regs = {}, start = 0, budget = 100} = {}) => {
      assert.equal(counts.length, 2 * swaps);
      const initial = Object.assign(input.slice(), regs);
      const reset = () => {
        core.loadState(initial, pc + start);
        core.setDowncount(budget);
      };
      reset();
      for (let step = 0; step < steps; ++step) assert.equal(core.interpretOne(), 0, name);
      const expected = snapshot();
      for (const [i, handle] of handles.entries()) {
        reset();
        const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 6);
        hits.fill(0n);
        const label = [name, start, budget, cases, i].join(' ');
        assert.equal(core.runRegion(handle), 0, label);
        assert.deepEqual(snapshot(), expected, label);
        const wanted = Array(6).fill(0n);
        if (i === 2) counts.forEach((n, j) => { wanted[j] = BigInt(n); });
        assert.deepEqual([...hits], wanted, label);
        direct += Number(hits[0] + hits[2] + hits[4]);
        helpers += Number(hits[1] + hits[3] + hits[5]);
      }
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, bc, beq, lwz} = asm;
    const exit = pc + 256;
    const pair = compile('pair', [lwz(0, 3, -4), lwz(31, 7, 0), b(pc + 8, exit)]);
    const both = [1, 0, 1, 0];
    for (const base of [scratch, alias]) {
      for (let offset = 0; offset <= 16; ++offset) {
        const result = pair(3, both, {regs:{3:base + 4 + offset, 7:base + 4 + offset}, budget:1});
        assert.equal(result[0], bytes.getUint32(offset));
        assert.equal(result[31], bytes.getUint32(offset + 4));
      }
    }
    assert.equal(pair(3, [0,1,1,0], {regs:{3:unmapped + 4, 7:scratch}})[31], 0x0180ff7f);
    assert.equal(pair(3, [1,0,0,1], {regs:{3:scratch + 4, 7:unmapped}})[0], 0x0180ff7f);
    pair(3, [0,1,0,1], {regs:{3:unmapped + 4, 7:unmapped + 4}});

    // Exercise the last legal word and every partial overlap. Only
    // scratch is restored by loadState, so the edge probes are read-only.
    const ram = core.ram();
    const end = new DataView(ram.buffer, ram.byteOffset, ram.length);
    for (const base of [0x80000000, 0xc0000000]) {
      for (let left = 7; left >= 0; --left) {
        const at = ram.length - left;
        const result = pair(3, left >= 4 ? both : [0,1,1,0],
          {regs:{3:base + at + 4, 7:base + ram.length - 4}});
        if (left >= 4) assert.equal(result[0], end.getUint32(at));
        assert.equal(result[31], end.getUint32(ram.length - 4));
      }
    }

    // Byte and halfword operations must stay narrow. A single word
    // swap cannot justify the mask setup even alongside both widths.
    const lbz = (34 << 26) | (4 << 21) | (3 << 16);
    const lhz = (40 << 26) | (5 << 21) | (3 << 16) | 2;
    compile('one word', [lbz, lwz(6, 3, 0), lhz, b(pc + 12, exit)], 0)(4, []);
    const mixed = compile('widths', [lbz, lwz(6, 3, 0), lhz, lwz(9, 3, 1), b(pc + 16, exit)]);
    const widths = mixed(5, both);
    assert.equal(widths[4], bytes.getUint8(0));
    assert.equal(widths[5], bytes.getUint16(2));
    assert.equal(widths[9], bytes.getUint32(1));

    // The first load installs a new base for both following addresses.
    const chain = compile('dependent', [lwz(3, 8, 0), lwz(4, 3, 0), lwz(5, 3, 4), b(pc + 12, exit)], 3);
    assert.equal(chain(4, [1,0,1,0,1,0])[5], bytes.getUint32(12));
    const branch = compile('branch', [addi(7, 3, 4), beq(pc + 4, exit),
      lwz(4, 7, -4), lwz(5, 7, 0), b(pc + 16, exit)]);
    assert.equal(branch(2, [0,0,0,0], {budget:2})[47], pc + 8);
    assert.equal(branch(2, [0,0,0,0], {regs:{32:0x20000000}})[47], exit);
    branch(5, both, {budget:3});
    branch(3, both, {start:8});

    // The same mask serves successive dispatches in one activation.
    const loop = compile('backedge', [lwz(4, 3, 0), lwz(5, 3, 4),
      addi(3, 3, 8), bc(16, 0, pc + 12, pc)]);
    assert.equal(loop(4, both, {regs:{35:3}, budget:1})[47], pc);
    assert.equal(loop(12, [3,0,3,0], {regs:{35:3}})[5], bytes.getUint32(20));
    assert.deepEqual(plain.report(), marked.report());
    assert.ok(direct && helpers);
    console.log('Dolphin swap comparisons', {fprf, cases, direct, helpers, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
