// SPDX-License-Identifier: GPL-2.0-or-later
// Restricted to the two synthetic programs in guest-multiblock.mjs. They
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
function unpack(bytes) {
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

// Every test block has four single-cycle operations. Preserve the original
// dirty flushes and early returns. An interior exit commits PC and cycles
// once before deciding whether to enter the next body in the same frame.
export function joinBlocks(modules, start, [pc, npc, downcount, version]) {
  assert.equal(modules.length, 3);
  assert.equal(version, 1);
  const blocks = modules.map(unpack);
  const {header, sections, locals} = blocks[0];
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
  const body = [...locals, ...state, 0x24, 0, ...store(downcount, [0x23, 1])];
  const skipped = [];
  for (const [i, block] of blocks.entries()) {
    assert.deepEqual(block.header, header);
    assert.deepEqual(block.sections, sections);
    assert.deepEqual(block.locals, locals);
    body.push(0x41, i + 1, 0x24, 3); // entered = i + 1
    for (const [reg, init] of block.loads) {
      // A matching offset and local index were populated on the preceding
      // path. No stateful helper may intervene. The normal flush keeps
      // memory current in case this block exits early or takes a fault.
      if (blocks[i - 1]?.loads.get(reg)?.equals(init)) skipped.push(reg);
      else body.push(...init);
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
