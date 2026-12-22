// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callerSiblings} from './rust-regions/paired-call.js';

const entry = 0x80001000, end = entry+320;
function fixture() {
  const caller = {entry,entries:Array.from({length:64},(_,i) => entry+4*i)};
  const body = entries => ({entry:entries[0],entries,layout:0x225b3795,heapBases:[4,8],
    code:new Uint8Array(20),relocs:[]});
  const fragment = body(caller.entries.slice());
  const continuations = [body([end-16,end-12]),body([end-8])];
  const claimed = () => [fragment,...continuations].map(f => ({...f,entries:f.entries.slice()}));
  return {caller,result:{fragment,continuations},claimed};
}

test('binds untouched siblings of a capped primary after entry claiming', () => {
  const {caller,result,claimed} = fixture();
  const validate = callerSiblings(caller,end,result);
  validate(claimed());
  validate([{},...claimed(),{}]);
  for (const change of [
    fs => fs.pop(), fs => fs.reverse(), fs => fs[1].entries.pop(),
    fs => fs[2].code = fs[2].code.slice(), fs => fs[1].relocs = [],
    fs => fs[1].layout++, fs => fs[2].entry -= 4, fs => fs[1].heapBases = [4,12]
  ]) {
    const fs = claimed();
    change(fs);
    assert.throws(() => validate(fs),/continuation claim/);
  }
});

test('refuses continuation overlap, drift and unsupported layouts', () => {
  for (const change of [
    (c,r) => c.entries.pop(), (c,r) => r.fragment.entries.pop(),
    (c,r) => r.continuations.length = 0, (c,r) => r.continuations[0].entries[1] = end,
    (c,r) => r.continuations[0].entries[1] = c.entry, (c,r) => r.continuations[0].entries[1] = end-8,
    (c,r) => r.continuations[1].layout++, (c,r) => r.continuations[0].heapBases[0]++,
    (c,r) => r.continuations[1].cold = {}
  ]) {
    const {caller,result} = fixture();
    change(caller,result);
    assert.throws(() => callerSiblings(caller,end,result),/continuation/);
  }
});
