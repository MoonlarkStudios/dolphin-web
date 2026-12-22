// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {padLoadGroup} from './rust-regions/load-groups.js';
import {bindLoadProbe,loadDigest} from './rust-regions/load-live.js';

// A tiny synthetic function makes an accidental local.set observable.
// The guarded arm computes a different result from the original access.
function fixture() {
  const ram = [0x41,0x80,0x80,0x80,0x80,0x7f];
  const before = [1,4,0x7f,0x41,42,0x21,1];
  const guard = [...ram,0x21,1,0x41,0,0x41,0,0x4d,4,0x40];
  const fast = [0x20,1,0x20,3,0x6a,0x21,1,0x41,7,0x21,1,5];
  const group = [...ram,0x1a,0x20,1,0x41,5,0x6a,0x21,1];
  const after = [0x20,1,11];
  const start = before.length, hot = start+guard.length, fallback = hot+fast.length;
  const end = fallback+group.length+1;
  const heap = offset => ({kind:'heap',name:'ram_base',form:'const',offset});
  const entry = 0x80000000;
  const original = {entry,entries:[entry],layout:1,heapBases:[0xf0000000,4096],
    code:Uint8Array.from([...before,...group,...after]),relocs:[heap(start+1)]};
  const fragment = {...original,code:Uint8Array.from([...before,...guard,...fast,...group,11,...after]),
    relocs:[heap(fallback+1),heap(start+1)]};
  return {original,edit:{fragment,sites:[{start,hot,fallback,end}]}};
}

function run({code}) {
  const module = new WebAssembly.Module(Uint8Array.from([
    0,97,115,109,1,0,0,0,1,5,1,0x60,0,1,0x7f,3,2,1,0,7,5,1,1,102,0,0,
    10,code.length+2,1,code.length,...code
  ]));
  return new WebAssembly.Instance(module).exports.f();
}

test('padding preserves both heap slots, access offsets and the original local',async () => {
  const {original,edit} = fixture(), {fragment,sites:[{start,fallback,end}]} = edit;
  const before = structuredClone({original,edit});
  const padded = padLoadGroup(edit,original);
  assert.deepEqual({original,edit},before);
  const code = fragment.code.slice();
  code.fill(1,start+6,fallback);
  code[start+6] = 0x1a;
  code[end-1] = 1;
  assert.deepEqual(padded,{...fragment,code});
  assert.notEqual(await loadDigest([padded]),await loadDigest([fragment]));
  assert.equal(run(original),47);
  assert.notEqual(run(fragment),47);
  assert.equal(run(padded),47);
});

test('rejects a stale source, shifted tags or ambiguous padding without editing the guard',() => {
  for (const corrupt of [
    ({sites}) => sites.push(sites[0]),
    ({sites:[s]}) => s.start--,
    ({sites:[s]}) => s.hot += 0.5,
    ({sites:[s]}) => s.hot = s.fallback,
    ({sites:[s]}) => s.fallback++,
    ({sites:[s]}) => s.end = 2**32,
    ({sites:[s],fragment:f}) => f.code[s.start] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.start+5] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.start+6] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.hot-2] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.fallback-1] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.fallback] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.end-1] ^= 1,
    ({sites:[s],fragment:f}) => f.code[s.end] ^= 1,
    ({fragment:f}) => f.relocs.pop(),
    ({fragment:f}) => f.relocs.push(f.relocs.at(-1)),
    ({fragment:f}) => f.relocs[1].form = 'offset',
    ({fragment:f}) => f.relocs[1].name = 'l1_base',
    ({fragment:f}) => f.relocs[1].offset++,
    ({fragment:f}) => f.relocs[0] = {...f.relocs[1]},
    ({sites:[s],fragment:f}) => f.relocs[0].offset = s.start-4,
    ({sites:[s],fragment:f}) => f.relocs[0].offset = s.end-5,
    ({sites:[s],fragment:f}) => f.relocs[0] = {kind:'hint',offset:s.hot-2,likely:true},
    ({sites:[s],fragment:f}) => f.relocs[0] = {kind:'hint',offset:s.end-1,likely:false}
  ]) {
    const {original,edit} = fixture();
    corrupt(edit);
    const before = structuredClone(edit);
    assert.throws(() => padLoadGroup(edit,original),/padded load/);
    assert.deepEqual(edit,before);
  }
});

test('padded timing rejects instrumentation and does not allocate counters',() => {
  const core = {HEAPU8:new Uint8Array(new SharedArrayBuffer(16))};
  const owners = Array.from({length:10},(_,i) => 0x80000000+4*i);
  const recipe = {owners,targets:owners.slice(0,2).map(owner => ({owner,pc:owner}))};
  const bind = marker => bindLoadProbe(core,{}, {},recipe,marker,'padded');
  assert.ok(!('snapshot' in bind()));
  assert.throws(() => bind(() => {}),/mode/);
});
