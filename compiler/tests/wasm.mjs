// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const path = '../target/wasm32-unknown-unknown/release/examples/workspace_probe.wasm';
const module = new WebAssembly.Module(readFileSync(new URL(path, import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const {workspace_probe:probe, memory} = new WebAssembly.Instance(module).exports;
const initialBytes = memory.buffer.byteLength;

// The Wasm fixture reserves four input bytes and writes five output bytes.
// Use JS arithmetic as an independent check around the wasm32 overflow boundary.
const sizes = [...Array.from({length:34}, (_, i) => i), 0x7fffffff, 0x80000000, 0xffffffff];
let count = 0;
for (const scratch of sizes) {
  for (const output of sizes) {
    const expected = 4 + scratch + output > 32 ? 1 : output < 5 ? 2 : 0;
    assert.equal(probe(scratch, output, count++ & 255), expected, `scratch=${scratch} output=${output}`);
  }
}
assert.equal(memory.buffer.byteLength, initialBytes);
console.log(count, 'wasm32 workspace cases passed without memory growth');
