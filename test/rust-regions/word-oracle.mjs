// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {RegionLowering} from './lower.js';

const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const scratch = 0x8010_0000;
const uncached = 0xc010_0000;
const unmapped = 0x0010_0000;

// Unmapped reads return zero and unmapped writes leave scratch alone.
// Record effective addresses and the store payload at the actual calls.
// Each case takes at most one read and one write fallback.
function record(address, local) {
  const offset = [];
  do {
    offset.push((address & 127) | (address > 127 ? 128 : 0));
    address >>>= 7;
  } while (address);
  return [0x41, 0, 0x20, local, 0x36, 2, ...offset];
}

function capture(address, store) {
  // The stack holds a state pointer, EA and optional value. Use two test
  // locals so every argument and original scratch local survives intact.
  return [
    ...(store ? [0x21, 66, ...record(address + 32, 66)] : []),
    0x22, 65, ...record(address + (store ? 28 : 24), 65),
    ...(store ? [0x20, 66] : [])
  ];
}

function instrument(fragment, offset, address) {
  assert.equal(fragment.code[offset], 0x20);
  assert.ok(fragment.code[offset + 1] >= 9 && fragment.code[offset + 1] < 40);
  const imports = relocs => relocs.filter(r => r.kind === 'import').sort((a, b) => a.offset - b.offset);
  const sites = [{offset, address, edge:false}];
  for (const r of imports(fragment.relocs)) {
    assert.ok(['read_u32', 'write_u32'].includes(r.name));
    assert.equal(fragment.code[r.offset - 1], 0x10);
    sites.push({offset:r.offset - 1, address:address + (r.name === 'read_u32' ? 8 : 16), edge:false});
  }
  let {code, relocs} = instrumentSites({...fragment, sites:sites.sort((a, b) => a.offset - b.offset)});
  assert.deepEqual([...code.subarray(17, 19)], [2, 0x7f]); // last group is i32 locals 63 and 64
  code[17] += 2;
  for (const r of imports(relocs).reverse()) {
    const at = r.offset - 1;
    const bytes = capture(address, r.name === 'write_u32');
    code = Uint8Array.of(...code.subarray(0, at), ...bytes, ...code.subarray(at));
    relocs = relocs.map(site => site.offset < at ? site : {...site, offset:site.offset + bytes.length});
  }
  return {...fragment, code, relocs};
}

function checkSites(source, candidate) {
  assert.deepEqual(candidate.entries, source.entries);
  assert.deepEqual(candidate.heapBases, source.heapBases);
  assert.equal(candidate.relocs.length, source.relocs.length);
  for (const [i, {offset, ...target}] of candidate.relocs.entries()) {
    const {offset:old, ...original} = source.relocs[i];
    assert.deepEqual(target, original);
    const size = target.kind === 'hint' ? 1 : 5;
    assert.deepEqual(candidate.code.slice(offset, offset + size), source.code.slice(old, old + size));
    if (size === 5) assert.equal(candidate.code[offset - 1], source.code[old - 1]);
  }
}

export function checkWord({core, pc, asm, bigEndian, mask, cppRegion, snapshot, fprf}) {
  const module = new WebAssembly.Module(readFileSync(worker));
  const plain = new RegionLowering(module, undefined, 'word');
  const address = core.module._malloc(40) >>> 0;
  assert.ok(address && address % 8 === 0);
  const marked = new RegionLowering(module, (f, at) => instrument(f, at, address), 'word');
  let cases = 0, reached = 0, reads = 0, writes = 0;
  const input = new Uint32Array(248);
  input[3] = input[7] = scratch;
  input[4] = 0x89abcdef;
  input[8] = scratch + 16;
  input[31] = scratch + 128;
  input[37] = 0x2032;
  input.set([0x78563412, 0xefcdab89, 0xbebafeca, 0x11223344, 0x08001080], 176);
  input[208] = 0xaabbccdd;

  function translate(name, words) {
    core.load(pc, bigEndian(words));
    core.loadState(input, pc);
    const source = core.translate(pc, {ranges:[[pc, pc + 4 * words.length]], mask});
    assert.ok(source, name);
    return source;
  }

  function compile(name, words, loads, stores) {
    const source = translate(name, words);
    const original = structuredClone(source);
    const before = plain.report();
    const candidate = plain.lower(source);
    const counted = marked.lower(source);
    assert.deepEqual(source, original, name);
    assert.deepEqual(plain.report(), marked.report(), name);
    assert.equal(plain.report().words - before.words, loads + stores, name);
    assert.equal(candidate !== source, loads + stores > 0, name);
    assert.equal(source.code.length - candidate.code.length, 7 * loads + 4 * stores, name);
    checkSites(source, candidate);
    const handles = [cppRegion(source), cppRegion(candidate), cppRegion(counted)];
    if (candidate !== source) assert.equal(new Set(handles).size, 3, name);

    return (steps, {regs = {}, start = 0, budget = 100, visits = 1, read = 0, write = 0, value = 0} = {}) => {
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
        const hits = new BigUint64Array(core.module.HEAPU8.buffer, address, 3);
        const args = new Uint32Array(core.module.HEAPU8.buffer, address + 24, 3);
        hits.fill(0n);
        args.fill(0);
        const label = [name, start, budget, read, write, i].join(' ');
        assert.equal(core.runRegion(handle), 0, label);
        assert.deepEqual(snapshot(), expected, label);
        assert.deepEqual([...hits], i === 2 ? [BigInt(visits), BigInt(!!read), BigInt(!!write)] : [0n, 0n, 0n], label);
        assert.deepEqual([...args], i === 2 ? [read, write, value] : [0, 0, 0], label);
        reached += Number(hits[0]);
        reads += Number(hits[1]);
        writes += Number(hits[2]);
      }
      ++cases;
      return expected;
    };
  }

  try {
    const {addi, b, beq, lwz} = asm;
    const stw = (s, a, d) => (36 << 26) | (s << 21) | (a << 16) | (d & 0xffff);
    const exit = pc + 256;
    // Cover every signed LEB width transition and both D-form limits.
    // r0 is a real load destination and store source. r31 is a high base.
    for (const d of [-32768, -8193, -8192, -65, -64, -1, 0, 1, 63, 64, 8191, 8192, 32767]) {
      const copy = compile('copy ' + d, [lwz(0, 3, d), stw(0, 31, d), b(pc + 8, exit)], 1, 1);
      const run = (from, to, read = 0, write = 0, value = 0) =>
        copy(3, {regs:{3:from - d, 31:to - d}, read, write, value, budget:1});
      assert.equal(run(scratch, uncached + 128)[208], 0x78563412);
      for (const low of [1, 2, 3]) run(uncached + low, scratch + 128 + low);
      assert.equal(run(unmapped, scratch + 128, unmapped)[208], 0);
      assert.equal(run(scratch, unmapped + 128, 0, unmapped + 128, 0x12345678)[0], 0x12345678);
      run(unmapped, unmapped + 128, unmapped, unmapped + 128);
    }

    // Read only at the last complete word of MEM1, and across a carry
    // into the cached or uncached view bit. No writes outside scratch.
    const edge = compile('RAM edges', [lwz(4, 3, 32767), b(pc + 4, exit)], 1, 0);
    const ram = core.ram();
    const bytes = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
    for (const base of [0x80000000, 0xc0000000]) {
      for (const at of [64, ram.length - 4])
        assert.equal(edge(2, {regs:{3:base + at - 32767}})[4], bytes.getUint32(at));
    }

    // The store source can be its own base. Reload from the other alias.
    const alias = compile('store base', [stw(3, 3, -4), lwz(9, 7, 0), b(pc + 8, exit)], 1, 1);
    assert.equal(alias(3, {regs:{3:scratch + 4, 7:uncached}})[9], scratch + 4);
    alias(3, {regs:{3:unmapped + 4}, write:unmapped, value:unmapped + 4});

    // The first load changes r3 to scratch + 8. Both arithmetic and an
    // unmodified stwu change it again before later address calculations.
    const changed = compile('clobbers', [lwz(3, 8, 0), lwz(4, 3, 0), addi(3, 3, 4),
      stw(4, 3, 0), asm.stwu(4, 3, 4), lwz(7, 3, 0), b(pc + 24, exit)], 3, 1);
    assert.equal(changed(7)[7], 0xcafebabe);

    const branch = compile('branch', [addi(7, 3, 4), beq(pc + 4, exit),
      lwz(4, 7, -4), stw(4, 3, 4), b(pc + 16, exit)], 1, 1);
    assert.equal(branch(2, {regs:{32:0x20000000}, visits:0})[47], exit);
    assert.equal(branch(2, {budget:2, visits:0})[47], pc + 8);
    assert.equal(branch(5, {budget:3})[177], 0x78563412);
    branch(3, {start:8, regs:{7:unmapped + 4}, read:unmapped});
    const loop = compile('backedge', [lwz(4, 3, 0), addi(4, 4, 1),
      stw(4, 3, 0), asm.bc(16, 0, pc + 12, pc)], 1, 1);
    assert.equal(loop(12, {regs:{35:3}, visits:3})[176], 0x7b563412);

    const lwzu = lwz(4, 3, 4) | (1 << 26);
    for (const [name, op] of [['load into base', lwz(3, 3, 0)], ['lwzu', lwzu],
      ['stwu', asm.stwu(4, 3, 4)], ['indexed', asm.lwzx(4, 3, 6)]])
      compile(name, [op, b(pc + 4, exit)], 0, 0)(2, {visits:0});

    // Never assemble deliberately invalid relocation metadata.
    function refuse(fragment) {
      assert.equal(plain.lower(fragment), fragment);
      assert.equal(marked.lower(fragment), fragment);
    }
    refuse(translate('literal zero', [lwz(4, 0, 16), b(pc + 4, exit)]));
    const source = translate('sites', [lwz(4, 3, 0), b(pc + 4, exit)]);
    for (const kind of ['heap', 'import']) {
      const site = source.relocs.find(r => r.kind === kind);
      assert.ok(site);
      refuse({...source, relocs:source.relocs.filter(r => r !== site)});
      refuse({...source, relocs:[...source.relocs, {...site, offset:site.offset + 1}]});
    }
    assert.deepEqual(plain.report(), marked.report());
    assert.ok(reached && reads && writes);
    console.log('Dolphin word comparisons', {fprf, cases, reached, reads, writes, ...plain.report()});
  } finally {
    core.module._free(address);
  }
}
