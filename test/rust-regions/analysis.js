// SPDX-License-Identifier: GPL-2.0-or-later
// Only copied metadata crosses this boundary. The oracle has already
// re-read the four instructions, checked the plan hash and claimed entries.
import {unpackFragment} from './direct.js';

const inputWords = 8 + 2 * (5 + 2 * 12);
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;

export function analysisCompiler(module) {
  let active, copied, output, failed = false;
  const {memory, analysis_v1:emit} = new WebAssembly.Instance(module, {analysis:{
    read(ptr, count) {
      if (!active || copied || ptr <= 0 || ptr % 4 || count !== active.length)
        throw Error('Invalid analysis read');
      new Uint32Array(memory.buffer, ptr, count).set(active);
      copied = true;
    },
    publish(ptr, length) {
      if (!active || !copied || output || ptr <= 0 || length <= 24 || length > 536)
        throw Error('Invalid analysis result');
      output = new Uint8Array(memory.buffer, ptr, length).slice();
    }
  }}).exports;
  if (!(memory.buffer instanceof ArrayBuffer) || typeof emit !== 'function' || emit.length !== 7)
    throw Error('Invalid analysis worker');
  const size = memory.buffer.byteLength;
  return ({entry, compilerVersion, codegenMask, layout, words, packet, hash, optimized}) => {
    if (active || failed) throw Error('Analysis compiler unavailable');
    if (![entry, compilerVersion, codegenMask, layout].every(u32) || typeof optimized !== 'boolean' ||
        !(packet instanceof Uint32Array) || !(packet.buffer instanceof ArrayBuffer) ||
        packet.length !== inputWords || !Array.isArray(words) || words.length !== 4 ||
        ![14, 26, 43, 55].every((at, i) => packet[at] === words[i]) ||
        typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash)) return null;
    active = packet;
    copied = false;
    try {
      const ok = emit(entry, compilerVersion, codegenMask, layout, BigInt('0x' + hash), packet.length, Number(optimized));
      if (!copied || ok !== Number(Boolean(output)) || memory.buffer.byteLength !== size)
        throw Error('Inconsistent analysis response');
      const exit = entry + 12 + ((words[3] << 6) >> 6);
      return output ? unpackFragment(output, entry, layout, exit) : null;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      active = output = undefined;
    }
  };
}
