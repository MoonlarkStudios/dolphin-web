// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const policy = new WebAssembly.Module(readFileSync(new URL(
  '../target/wasm32-unknown-unknown/release/region_policy.wasm', import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(policy), []);
assert.deepEqual(WebAssembly.Module.exports(policy).filter(item => item.kind === 'function'),
  [{name:'region_bytes', kind:'function'}]);
const {region_bytes:quote, memory} = new WebAssembly.Instance(policy).exports;
assert.equal(quote.length, 7);
assert.equal(memory.buffer instanceof SharedArrayBuffer, false);
const initial = memory.buffer.byteLength;
const sessionLimit = 192 << 20, jobLimit = 16 << 20, entryLimit = 512 << 10;
let cases = 0;
for (const modules of [0, 255, 256, 0xffffffff])
  for (const entries of [0, entryLimit - 1, entryLimit, 0xffffffff])
    for (const bytes of [0, sessionLimit - 124, sessionLimit - 123, 0xffffffff])
      for (const code of [0, 100, jobLimit - 24, jobLimit - 23, 0xffffffff])
        for (const targets of [0, 1, 512, 0xffffffff])
          for (const ranges of [0, 1, 3, 0x80000000])
            for (const members of [0, 1, 2, 0xffffffff]) {
              const size = code + 4 * (targets + 2 * ranges + 3 * members);
              const fits = code && targets && members && ranges >= members && modules < 256 &&
                entries + targets <= entryLimit && bytes + size <= sessionLimit && size <= jobLimit;
              assert.equal(quote(modules, entries, bytes, code, targets, ranges, members), fits ? size : 0);
              cases++;
            }
assert.equal(memory.buffer.byteLength, initial);
console.log(cases, 'region policy cases matched');
