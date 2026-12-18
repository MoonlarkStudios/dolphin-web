// SPDX-License-Identifier: GPL-2.0-or-later
// Restricted to the synthetic programs in guest-multiblock.mjs. They
// use scratch locals only after assignment, never replace code, and have
// no mode changes, performance monitors or external interrupts.
import assert from 'node:assert/strict';
import {checkFrame, entryLoads} from '../guest-frame.mjs';

const uleb = n => n < 128 ? [n] : [128 | (n & 127), ...uleb(n >>> 7)];
const sized = bytes => [...uleb(bytes.length), ...bytes];

function i32(value) {
  // PowerPC addresses above 0x7fffffff are negative i32.const immediates.
  const rest = value >> 7, byte = value & 127;
  return rest === (byte & 64 ? -1 : 0) ? [byte] : [128 | byte, ...i32(rest)];
}

// The pinned emitter produces one function with a zero status on its
// normal exit. Split only at structural boundaries, never opcode searches.
export function unpack(bytes) {
  checkFrame(bytes, [], false, 'expected ordinary locals');
  let pos = 8;
  function read() {
    let n = 0;
    for (let shift = 0; shift < 32; shift += 7) {
      const byte = bytes.readUInt8(pos++);
      n += (byte & 127) * 2 ** shift;
      if (byte < 128) return n;
    }
    assert.fail('Invalid LEB');
  }
  const header = bytes.subarray(0, pos);
  const sections = {};
  for (const id of [1, 2, 3, 7]) {
    assert.equal(read(), id);
    const size = read();
    sections[id] = bytes.subarray(pos, pos + size);
    pos += size;
  }
  assert.equal(read(), 10);
  assert.equal(read(), bytes.length - pos);
  assert.equal(read(), 1);
  assert.equal(read(), bytes.length - pos);
  const localsStart = pos;
  for (let i = read(); i; --i) { read(); read(); }
  const locals = bytes.subarray(localsStart, pos);
  const loads = new Map();
  for (const reg of entryLoads(bytes)) {
    const begin = pos;
    pos += 4;  // local.get 0 / i32.load align=2, already checked by entryLoads
    read();    // GPR offset
    assert.equal(bytes.readUInt8(pos++), 0x21); // local.set
    assert.equal(read(), reg + 8);
    loads.set(reg, bytes.subarray(begin, pos));
  }
  assert.deepEqual([...bytes.subarray(-3)], [0x41, 0, 0x0b]);
  return {header, sections, locals, loads, ops:bytes.subarray(pos, -3)};
}

// A and D start with the fixture's stw/lwz at 16(r1), after an add in A.
// Match both complete guard prefixes at those fixed instruction boundaries.
// The full register cache declares every GPR touched, even write-only ones.
function shareRamOffset([a, b, c, d], words) {
  // A's register declaration alone cannot exclude a write after the
  // store. Require the original arithmetic, store, compare and branch.
  assert.deepEqual(words.slice(0, 4), [0x38630001, 0x90610010, 0x2c030000, 0x41820014],
    'Unexpected store block');
  assert.ok(a.loads.get(1)?.equals(d.loads.get(1)) && !b.loads.has(1) && !c.loads.has(1),
    'Expected an unchanged address register between the store and load');
  const address = [0x20, 9, 0x41, 16, 0x6a, 0x21, 1]; // local 1 = r1 + 16
  const guard = [
    0x20, 1, 0x41, ...i32(0x80000000), 0x73, 0x41, ...i32(0xbfffffff), 0x71,
    0x22, 3, 0x41, ...i32(24 * 1024 * 1024 - 4), 0x4d, 0x04 // tee offset, le_u, if
  ];
  const write = [0x20, 0, 0x20, 11, 0x41, 1, 0x6a, 0x21, 11, 0x1a, // addi r3,r3,1
    ...address, 0x20, 11, 0x21, 2, ...guard, 0x40];
  const read = [...address, 0x20, 0, ...guard, 0x7f];
  assert.deepEqual(a.ops.subarray(0, write.length), Buffer.from(write));
  assert.deepEqual(d.ops.subarray(0, read.length), Buffer.from(read), 'Expected a matching word load');
  // Save only the checked RAM offset. A slow store calls a stateful helper
  // and ends the path at A. No other path enters D in this function.
  a.ops = [...write, 0x20, 3, 0x21, 63, ...a.ops.subarray(write.length)];
  // Keep the original direct load and byte swap. A constant selects the
  // proven arm without a second address calculation or bounds comparison.
  d.ops = [0x20, 0, 0x20, 63, 0x21, 3, 0x41, 1, 0x04, 0x7f, ...d.ops.subarray(read.length)];
}

// Every test block has four single-cycle operations. Preserve the original
// dirty flushes and early returns. An interior exit commits PC and cycles
// once before deciding whether to enter the next body in the same frame.
export function joinBlocks(modules, words, start, [pc, npc, downcount, version]) {
  assert.ok(modules.length >= 2 && modules.length <= 4);
  assert.equal(version, 1);
  const blocks = modules.map(unpack);
  const {header, sections, locals} = blocks[0];
  const share = blocks.length === 4;
  if (share) shareRamOffset(blocks, words);
  // Test-only globals for inspecting the path and simulating a stop request.
  const names = ['state', 'budget', 'stop', 'entered', 'lastPC'];
  const extras = names.flatMap(name => [
    ...sized(Buffer.from('test')), ...sized(Buffer.from(name)), 3, 0x7f, 1 // mutable i32
  ]);
  const imports = sections[2];
  assert.equal(imports[0], 17); // 16 helper functions and shared memory
  const state = [0x20, 0]; // local.get 0
  const load = offset => [...state, 0x28, 2, ...uleb(offset)];
  const store = (offset, value) => [...state, ...value, 0x36, 2, ...uleb(offset)];
  // In the fixed layout, the state parameter and 62 locals occupy 0..62.
  const frame = share ? [locals[0] + 1, ...locals.subarray(1), 1, 0x7f] : locals;
  const body = [...frame, ...state, 0x24, 0, ...store(downcount, [0x23, 1])];
  const skipped = [], resident = new Map();
  for (const [i, block] of blocks.entries()) {
    assert.deepEqual(block.header, header);
    assert.deepEqual(block.sections, sections);
    assert.deepEqual(block.locals, locals);
    body.push(0x41, i + 1, 0x24, 3); // entered = i + 1
    for (const [reg, init] of block.loads) {
      // The full, fixed register cache updates a unique slot per GPR.
      // A later block may reuse it even if an intervening body did not
      // touch that register. Keep all dirty flushes for faults and exits.
      if (resident.get(reg)?.equals(init)) skipped.push(reg);
      else {
        body.push(...init);
        resident.set(reg, init);
      }
    }
    body.push(...block.ops, ...store(pc, load(npc)),
      ...load(pc), 0x24, 4, // observe before the outer oracle copies npc to pc
      ...store(downcount, [...load(downcount), 0x41, 4, 0x6b]));
    if (i + 1 === blocks.length) break;
    const address = i32(start + 16 * (i + 1));
    body.push(...load(npc), 0x41, ...address, 0x47,  // npc != expected
      ...load(downcount), 0x41, 0, 0x4c, 0x72,       // || downcount <= 0
      0x23, 2, 0x72,                                // || stop
      0x04, 0x40, 0x41, 0, 0x0f, 0x0b);             // if so return 0
  }
  body.push(0x41, 0, 0x0b);
  const bytes = Uint8Array.from([...header, 1, ...sized(sections[1]),
    2, ...sized([imports[0] + names.length, ...imports.subarray(1), ...extras]),
    3, ...sized(sections[3]), 7, ...sized(sections[7]), 10, ...sized([1, ...sized(body)])]);
  return {module:new WebAssembly.Module(bytes), skipped, downcount};
}
