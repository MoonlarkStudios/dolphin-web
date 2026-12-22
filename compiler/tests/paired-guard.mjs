// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {bindGuard, mark} from '../../test/rust-regions/paired-probe.js';
import {increment} from '../../test/gpr-traffic/emit.js';

const worker = new URL('../target/wasm32-unknown-unknown/release/examples/paired_guard.wasm', import.meta.url);

// Compile only a predicate. None of these tests install code in the player.
export function guardCompiler() {
  return bindGuard(new WebAssembly.Module(readFileSync(worker)));
}

const length = n => n < 128 ? [n] : [128 | (n & 127), ...length(n >>> 7)];
function instantiate(bytes) {
  const body = [0, ...bytes, 11];
  const code = [1, ...length(body.length), ...body];
  const module = Uint8Array.from([
    0,97,115,109,1,0,0,0,
    1,6,1,96,1,127,1,127, 3,2,1,0, 5,4,1,1,1,1,
    7,16,2,6,109,101,109,111,114,121,2,0,3,114,117,110,0,0,
    10,...length(code.length),...code
  ]);
  return new WebAssembly.Instance(new WebAssembly.Module(module)).exports;
}

// Deliberately evaluate effective addresses one by one, without using
// the compiler's root registers, offsets, masks or range arithmetic.
function sequential(words, initial, gqr) {
  if (gqr !== 0) return 0;
  const reg = initial.slice();
  for (const word of words) {
    const op = word >>> 26, ra = word >>> 16 & 31, rt = word >>> 21 & 31;
    if (op === 4 || op === 19) continue;
    const base = ra ? reg[ra] : 0;
    const disp = op === 56 || op === 60 ? word << 20 >> 20 : word << 16 >> 16;
    if (op === 14 || op === 15) {
      reg[rt] = base + (op === 15 ? disp * 65536 : disp);
      continue;
    }
    const address = (base + disp) >>> 0;
    const width = op === 37 ? 4 : 8;
    const fits = start => address >= start && address + width <= start + 24 * 1024 * 1024;
    if (!fits(0x80000000) && !fits(0xc0000000)) return 0;
    if ((op === 50 || op === 54) && address % 4) return 0;
    if (op === 37) reg[ra] = address;
  }
  return 1;
}

function checkMarker(guard) {
  const code = Uint8Array.from([0, ...Array(18).fill(1), 0x41, 42, 11]);
  const relocs = [{kind:'hint', offset:18}, {kind:'hint', offset:19}];
  const original = {code, relocs};
  const changed = mark(original, 19, guard, 8192, increment);
  const delta = changed.code.length - code.length;
  assert.deepEqual(changed.relocs.map(r => r.offset), [18, 19 + delta]);
  assert.deepEqual(relocs.map(r => r.offset), [18, 19]);
  assert.throws(() => mark({code, relocs:[{kind:'import', offset:16}]}, 19, guard, 8192, increment));
  const {run, memory} = instantiate(changed.code.slice(1, -1));
  const state = new Uint32Array(memory.buffer);
  const expected = state.slice();
  const ptr = 128, gqr = (ptr + 4480) / 4;
  state[(ptr + 20) / 4 + 3] = expected[(ptr + 20) / 4 + 3] = 0x80000004;
  for (const flag of [0, 1, 0]) {
    state[gqr] = expected[gqr] = flag;
    assert.equal(run(ptr), 42);
    ++expected[8192 / 4 + 2*flag];
    assert.deepEqual(state, expected);
  }
}

function check() {
  const compile = guardCompiler();
  const ret = 0x4e800020;
  const d = (op, rt, ra, disp) => ((op << 26) | (rt << 21) | (ra << 16) |
    (disp & (op === 56 || op === 60 ? 4095 : 65535))) >>> 0;
  const psq = d(56, 1, 3, 0);
  const programs = [
    [psq, d(60, 1, 3, 8)],
    [d(56, 1, 3, -2048), d(60, 1, 3, 2047)],
    [d(37, 1, 1, -32), d(54, 6, 1, 16), psq, d(50, 6, 1, 16), d(14, 1, 1, 32)],
    [d(14, 4, 3, 12), d(56, 1, 4, -4), d(14, 4, 4, -16), d(60, 1, 4, 4)],
    [d(15, 31, 3, -32768), d(56, 1, 31, 0), d(60, 1, 31, 4)],
    [d(15, 4, 0, -32768), d(56, 2, 4, 8), d(60, 2, 4, 4)],
    [d(50, 2, 3, 3), d(54, 2, 3, 7), d(60, 2, 3, -1)],
    [d(56, 1, 3, 8), d(56, 2, 1, 16), (4 << 26) | (1 << 21) | (2 << 16) |
      (2 << 11) | (1 << 6) | (15 << 1), d(60, 1, 3, 0)]
  ];
  const addresses = [0, 4, 0x10000, 0x40000000, 0xffffffff, 0xcc008000];
  for (const alias of [0x80000000, 0xc0000000]) {
    for (const offset of [-1,0,1,3,4,7,8,16,31,32,2048,2049,65536]) addresses.push(alias + offset);
    for (const end of [0,1,4,7,8,9,11,12,15,16,17,24,2054,2055]) addresses.push(alias + 0x1800000 - end);
  }
  let cases = 0;
  for (const program of programs) {
    const words = [...program, ret];
    const result = compile(words);
    assert.ok(result);
    const {run, memory} = instantiate(result.bytes);
    const state = new Uint32Array(memory.buffer);
    const ptr = 128;
    state.fill(0xabababab);
    const regs = new Uint32Array(32);
    const counts = [0, 0];
    for (const base of addresses) for (const other of [base, 0xc0002000, 0]) {
      regs[1] = other;
      regs[3] = base;
      for (const gqr of [0, 1, 65536, 0x80000000]) {
        state.set(regs, (ptr + 20) / 4);
        state[(ptr + 4480) / 4] = gqr;
        const before = state.slice();
        const expected = sequential(words, regs, gqr);
        assert.equal(run(ptr), expected);
        assert.deepEqual(state, before);
        ++counts[expected];
        ++cases;
      }
    }
    assert.ok(counts[0] && counts[1]);
  }
  for (const words of [[ret], [psq], [psq | 4096, ret], [psq | 32768, ret],
    [d(37, 1, 0, 4), psq, ret], [psq, ret | 1], Array(257).fill(psq)])
    assert.equal(compile(words), null);
  for (const value of [psq + 2**32, psq + 0.5, psq - 2**32, String(psq), NaN, null])
    assert.equal(compile([value, ret]), null);
  // Two accesses through the same root can be legal in different views
  // but the single-interval proof deliberately refuses that wide span.
  const aliases = [psq, d(15, 4, 3, 0x4000), d(60, 1, 4, 0), ret];
  const registers = new Uint32Array(32);
  registers[3] = 0x80000000;
  assert.equal(sequential(aliases, registers, 0), 1);
  assert.equal(compile(aliases), null);
  checkMarker(compile(Uint32Array.of(psq, ret)).bytes);
  console.log('Rust paired memory predicates', {programs:programs.length, cases});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) check();
