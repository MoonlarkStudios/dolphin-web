// SPDX-License-Identifier: GPL-2.0-or-later
// Run after the standalone wasm32-unknown-unknown release build.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const url = new URL('../../target/wasm32-unknown-unknown/release/region_placement.wasm', import.meta.url);
const module = new WebAssembly.Module(readFileSync(url));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const image = () => new WebAssembly.Instance(module).exports;
const left = image(), right = image();
assert.ok(left.memory.buffer instanceof ArrayBuffer);
assert.notEqual(left.memory.buffer, right.memory.buffer);
for (const [name, arity] of Object.entries({begin_v1:1, member_v1:4, edge_v1:3, plan_v1:0, cluster_v1:1}))
  assert.equal(left[name].length, arity);
const clusters = core => [0, 1, 2].map(i => core.cluster_v1(i) >>> 0);
const invalid = 0xffffffff;
for (const core of [left, right]) {
  assert.equal(core.begin_v1(3), 1);
  assert.equal(core.member_v1(2, 0, 0, 0), 1);
  assert.equal(core.member_v1(0, 0, 1, 0xffffffff), 1);
  assert.equal(core.member_v1(1, 1, 1, 10), 1);
  assert.equal(core.edge_v1(2, 0, 0xffffffff), 1);
  assert.equal(core.edge_v1(0, 1, 0xffffffff), 1);
}
assert.equal(left.edge_v1(1, 0, 100000), 1);
assert.equal(left.plan_v1(), 1);
assert.deepEqual(clusters(left), [1, 1, 0]);
assert.deepEqual(clusters(right), [invalid, invalid, invalid]);
assert.equal(right.plan_v1(), 1);
assert.deepEqual(clusters(right), [0, 0, 0]);
assert.equal(right.cluster_v1(-1) >>> 0, invalid);
assert.equal(left.begin_v1(65537), 0);
assert.deepEqual(clusters(left), [invalid, invalid, invalid]);
assert.deepEqual(clusters(right), [0, 0, 0]);
