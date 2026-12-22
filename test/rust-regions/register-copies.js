// SPDX-License-Identifier: GPL-2.0-or-later
// Offline only. The census reads final Wasm code without guest memory.
import {transfer} from './expressions.js';

function check(ok) {
  if (!ok) throw Error('Invalid register copy evidence');
}

// The mask describes the whole run. Check each register once, including
// high registers with a two-byte unsigned offset and the sign bit of r31.
export function copyRecords(code, words) {
  check(words.length > 0 && words.length % 2 === 0);
  const records = new Map();
  let end = 0;
  for (let i = 0; i < words.length; i += 2) {
    const load = !!(words[i] >>> 31), start = words[i] & 0x7fffffff, mask = words[i+1];
    check(start > 0 && start >= end && mask !== 0);
    end = start;
    let remaining = mask;
    while (remaining) {
      const long = load && code[end+4] >= 128;
      const reg = code[end + (load ? 6 + Number(long) : 3)] - 8;
      check(reg >= 0 && reg < 32 && (remaining & 1 << reg));
      const offset = 20 + 4 * reg;
      const slot = offset < 128 ? [offset] : [offset,1];
      const pattern = load ? [32,0,40,2,...slot,33,8+reg] : [32,0,32,8+reg,54,2,...slot];
      check(pattern.every((b,j) => code[end+j] === b));
      remaining &= ~(1 << reg);
      end += pattern.length;
    }
    records.set(start,{mask,load,end});
  }
  return records;
}

export function registerCopies(module) {
  const run = transfer(module,'census','sites','register_copies_v1',1,(buffer,ptr,count,code) => {
    check(ptr % 4 === 0 && count <= code.length / 7);
    return copyRecords(code,new Uint32Array(buffer,ptr,count*2));
  });
  return code => code.length && code.length <= 262144 ? run(code,code.length) : null;
}
