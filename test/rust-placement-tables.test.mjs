// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {placementTables} from './rust-regions/placement-tables.js';

// The test uses artificial link positions and a deliberately wrong table.
// The live two-link replay also exercises valid coefficient contents.
function estimate(value) {
  return Uint8Array.of(0x20,2,0x41,11,0x76,0x41,3,0x74,0x41,value,0x6a,0x21,3,
    0x20,3,0x28,2,0,0x20,3,0x28,2,4,0x20,2,0x41,255,15,0x71,0x6c);
}

test('the comparison copy preserves instructions, width and the live fragment', async () => {
  const first = estimate(16),second = estimate(32);
  const a = placementTables(() => new Uint8Array(512));
  const b = placementTables(() => new Uint8Array(512));
  assert.deepEqual(a.copy(first,first.length),b.copy(second,second.length));
  assert.deepEqual(first,estimate(16));
  assert.deepEqual(second,estimate(32));
  await assert.rejects(a.verify(),/table/);
  assert.throws(() => a.copy(second,second.length),/table/);
});

test('reject inconsistent address encodings and ignore incomplete or unrelated sequences',async () => {
  const t = placementTables(() => new Uint8Array(8));
  const code = estimate(32);
  assert.equal(t.copy(code,code.length-1),undefined);
  for (const i of [0,3,5,8,12,16,22,25,27,28]) {
    const changed = code.slice();
    changed[i] ^= 1;
    assert.equal(t.copy(changed,changed.length),undefined);
  }
  assert.deepEqual(await t.verify(),{fres:0,frsqrte:0});
  for (const value of [0,6,79]) assert.throws(() => t.copy(estimate(value),code.length),/table/);
  assert.equal(t.copy(estimate(128),code.length),undefined);
  t.copy(code,code.length);
  await assert.rejects(t.verify(),/table/);
});
