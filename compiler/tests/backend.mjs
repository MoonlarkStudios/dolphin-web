// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const binary = new URL('../target/wasm32-unknown-unknown/release/compiler_worker.wasm', import.meta.url);
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;

// The compiler and every generated module own separate linear memories.
// Copy a successful result while the compiler's stack frame is still live.
export async function loadCompiler({trace = false} = {}) {
  let result;
  function publish(offset, length) {
    assert.equal(result, null);
    assert.ok(length > 0);
    result = new Uint8Array(memory.buffer, offset, length).slice();
  }
  const {instance} = await WebAssembly.instantiate(readFileSync(binary), {compiler:{publish}});
  const {memory, compile_v1:compile} = instance.exports;
  const initialBytes = memory.buffer.byteLength;
  return (pc, words, optimized) => {
    result = null;
    if (!u32(pc) || words.length !== 4 || !Array.from(words).every(u32) ||
        typeof optimized !== 'boolean') return null;
    const accepted = compile(pc, ...words, Number(optimized) | (trace ? 2 : 0));
    assert.equal(accepted, Number(result !== null));
    assert.equal(memory.buffer.byteLength, initialBytes);
    return result;
  };
}
