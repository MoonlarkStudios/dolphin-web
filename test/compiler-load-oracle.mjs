// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

const base = 0x8020_0000;
const trials = [
  {status:1, budget:1}, {status:2, budget:1}, {status:2, budget:2},
  {status:3, budget:3}, {status:3, offset:12}, {status:3, direct:true, budget:1, offset:4},
  {status:4, offset:-4}, {status:4, offset:16, direct:true}, {status:4, offset:12, length:15},
  {status:4, offset:1}, {status:4, direct:true, offset:3}, {status:4, uncached:true}
];

function compileVariants(compilers, pc, words) {
  const variants = [];
  for (const [trace, compile] of compilers.entries()) {
    for (const optimized of [false, true]) {
      const bytes = compile(pc, words, optimized);
      assert.ok(bytes, 'Rejected guarded load');
      const module = new WebAssembly.Module(bytes);
      assert.deepEqual(WebAssembly.Module.imports(module), []);
      const {memory, run} = new WebAssembly.Instance(module).exports;
      variants.push({trace, optimized, memory, run});
    }
  }
  return variants;
}

// Enable translation for a real data storage interrupt. The low address
// has no mapping in the pinned test core. The load must never retire.
function checkStorageFaults({core, pc, asm, bigEndian, snapshot, compilers}) {
  const unmapped = 0x0010_0080;
  let faults = 0;
  core.setMMUMode(true);
  try {
    for (const destination of [3, 4]) {
      const words = [asm.addi(3, 3, 4), asm.bc(12, 2, pc + 4, pc + 16),
        asm.lwz(destination, 3, 0), asm.b(pc + 12, pc + 20)].map(w => w >>> 0);
      core.load(pc, bigEndian(words));
      const variants = compileVariants(compilers, pc, words);
      for (const direct of [false, true]) {
        const input = new Uint32Array(248);
        input[3] = direct ? unmapped : unmapped - 4;
        input[4] = 0xfeedface;
        input[37] = 0x2032;
        core.loadState(input, direct ? pc + 8 : pc);
        core.setDowncount(9);
        const initial = snapshot();
        if (!direct) {
          assert.equal(core.interpretOne(), 0);
          assert.equal(core.interpretOne(), 0);
        }
        const before = snapshot();
        assert.equal(core.interpretOne(), 1);
        const fault = snapshot();
        assert.equal(fault[47], 0x300, 'DSI vector');
        assert.equal(fault[240], pc + 8, 'SRR0 must point to lwz');
        assert.equal(fault[242], unmapped, 'DAR');
        assert.equal(fault[destination], before[destination]);
        for (const {trace, optimized, memory, run} of variants) {
          const state = new Uint32Array(memory.buffer, 0, 254);
          state.set(initial);
          state.set([0, 0, base, 16], 250);
          assert.equal(run(), 4);
          assert.deepEqual(state.subarray(0, 250), before, 'State before faulting load');
          assert.equal(state[250], trace ? (direct || optimized ? 1 : 2) : 0);
          assert.equal(state[251], Number(trace && !direct));
          core.loadState(state.subarray(0, 248), state[47]);
          core.setDowncount(state[249] | 0);
          assert.equal(core.interpretOne(), 1);
          assert.deepEqual(snapshot(), fault, 'Resumed data storage interrupt');
        }
        ++faults;
      }
    }
  } finally {
    core.setMMUMode(false);
  }
  return faults;
}

export function checkGuardedLoads(context) {
  const {core, pc, asm, bigEndian, mask, cppRegion, snapshot, compilers, fprf} = context;
  // Dolphin sees all six words. Rust gets a window starting at the second,
  // outside the scratch bytes restored by the interpreter's loadState.
  const data = bigEndian([0x01020304, 0x11223344, 0x55667788, 0x99887766, 0xfedcba98, 0x456789ab]);
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const stepBlock = () => {
    assert.equal(core.interpretOne(), 0);
    assert.equal(core.interpretOne(), 0);
  };
  let cases = 0, resumed = 0;
  function check(bo, destination, source, displacement) {
    const words = [asm.addi(3, 3, 4), asm.bc(bo, 2, pc + 4, pc + 16),
      asm.lwz(destination, source, displacement), asm.b(pc + 12, pc + 20)].map(w => w >>> 0);
    const input = new Uint32Array(248);
    input[0] = base; // RA=0 must ignore this otherwise valid address.
    input[3] = 0x1234abcd;
    input[4] = 0xfeedface;
    input[37] = 0x2032;
    core.load(pc, bigEndian(words));
    core.load(base - 4, data);
    core.loadState(input, pc);
    const variants = compileVariants(compilers, pc, words);
    // An RA=0 load here would read unmapped memory. Stop at the guard.
    const handle = source && cppRegion(core.translate(pc, {ranges:[[pc, pc + 16]], mask}));
    const paths = source ? trials : [{status:4}, {status:4, direct:true}];
    for (const {status, direct = false, budget = 9, offset = 0, uncached = false, length = 16} of paths) {
      input[32] = (status === 1 || direct) === (bo === 12) ? 0x20000000 : 0;
      if (source) {
        const address = base + offset + (uncached ? 0x40000000 : 0);
        input[source] = address - displacement - (!direct && source === 3 ? 4 : 0);
      }
      const reset = () => {
        core.loadState(input, direct ? pc + 8 : pc);
        core.setDowncount(budget);
      };
      reset();
      const initial = snapshot();
      if (!direct) stepBlock();
      if (status === 3) stepBlock();
      const expected = snapshot();
      // Continue without a reset to get the independent result of a load
      // that Dolphin can execute but the guarded window cannot serve.
      const resume = status === 4 && source !== 0;
      if (resume) stepBlock();
      const full = snapshot();
      if (status === 3 || resume) assert.equal(full[destination], view.getUint32(offset + 4));
      if (source) {
        reset();
        assert.equal(core.runRegion(handle), 0);
        assert.deepEqual(snapshot(), full, 'C++ load region mismatch');
      }
      for (const {trace, optimized, memory, run} of variants) {
        const state = new Uint32Array(memory.buffer, 0, 260);
        state.set(initial);
        state.set([0, 0, base, length], 250);
        new Uint8Array(memory.buffer, 1024, length).set(data.subarray(4, 4 + length));
        const result = state.slice();
        result.set(expected);
        if (trace) {
          const readBase = status >= 3 && source !== 0 && !(optimized && !direct && source === 3);
          const omitFirst = optimized && status === 3 && destination === 3;
          result[250] = Number(!direct) + Number(readBase);
          result[251] = Number(!direct && !omitFirst) + Number(status === 3);
        }
        assert.equal(run(), status);
        assert.deepEqual(state, result, 'Guarded load state or traffic mismatch');
        if (resume) {
          core.loadState(state.subarray(0, 248), state[47]);
          core.setDowncount(state[249] | 0);
          stepBlock();
          assert.deepEqual(snapshot(), full, 'Resumed load differs from uninterrupted execution');
        }
      }
      ++cases;
      if (resume) ++resumed;
    }
  }
  for (const bo of [4, 12]) {
    check(bo, 4, 3, 0);
    check(bo, 3, 3, -32768);
    check(bo, 3, 5, 32767);
    check(bo, 4, 0, 0);
  }
  const faults = checkStorageFaults(context);
  assert.deepEqual({cases, resumed, faults}, {cases:76, resumed:36, faults:4});
  console.log('Guarded Dolphin load comparisons', {fprf, cases, resumed, faults});
}
