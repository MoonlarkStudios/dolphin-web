// SPDX-License-Identifier: GPL-2.0-or-later
// One verified analyzer block per synchronous Rust call. The modules
// observe private words but publish only counts and in-block positions.
import {readFileSync} from 'node:fs';

function check(ok) {
  if (!ok) throw Error('Invalid block classifier protocol');
}

export function blockClassifier(name,decode) {
  check(['scalar_spans','word_spans'].includes(name));
  const url = new URL('../../../compiler/target/wasm32-unknown-unknown/release/examples/'+name+'.wasm',
    import.meta.url);
  const module = new WebAssembly.Module(readFileSync(url));
  const version = name === 'scalar_spans' ? 'v3' : 'v1';
  let words, records, copied, end;
  const worker = new WebAssembly.Instance(module,{source:{
    read(ptr,count) {
      check(!copied && words?.length === count && ptr > 0 && ptr%4 === 0);
      new Uint32Array(worker.memory.buffer,ptr,count).set(words);
      copied = true;
    },
    record(start,length,...fields) {
      check(copied && start >= end && length > 0 && start+length <= words.length &&
        fields.every(n => Number.isSafeInteger(n) && n >= 0));
      end = start+length;
      records.push(decode(start,length,...fields));
    }
  }}).exports;
  return block => {
    check(!words && Array.isArray(block) && block.length >= 1 && block.length <= 264 &&
      Array.from(block).every(w => Number.isSafeInteger(w) && w >= 0 && w <= 0xffffffff));
    words = block;
    records = [];
    end = 0;
    copied = false;
    try {
      const count = worker[name+'_'+version](words.length);
      check(copied && count === records.length);
      return records;
    } finally {
      words = undefined;
      copied = false;
    }
  };
}
