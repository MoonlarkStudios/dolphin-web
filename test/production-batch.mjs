// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createBatch} from '../browser/compiler/batch.js';
import {composeCompiler,loadCompiler} from '../browser/compiler/index.js';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../compiler/target',import.meta.url));
const module = new WebAssembly.Module(readFileSync(join(target,'wasm32-unknown-unknown/release/region_worker.wasm')));
const input = Uint8Array.of(1,39,127,65,1,32,1,65,128,128,128,128,120,115,65,255,255,255,255,123,113,
  65,252,255,255,11,77,113,26,32,0,40,2,20,33,8,65,1,33,8,11);
const original = {code:input,entries:[4],heapBases:[8,12],relocs:[{offset:input.length-1,kind:'hint'},
  {offset:input.length-5,kind:'first'},{offset:input.length-5,kind:'second'}]};
const wasm = () => Uint8Array.of(0,97,115,109,1,0,0,0);
const lower = createBatch(module);

test('batch keeps ownership, relocation order and duplicate sites across two passes', () => {
  const before = structuredClone(original);
  const result = lower(original);
  const n = result.code.length;
  assert.ok(n < input.length - 7);
  assert.equal(result.entries,original.entries);
  assert.equal(result.heapBases,original.heapBases);
  assert.deepEqual(result.relocs,original.relocs.map((r,i) => ({...r,offset:i ? n-5 : n-1})));
  const snapshot = structuredClone(result);
  assert.deepEqual(lower(original),snapshot);
  assert.deepEqual(result,snapshot);
  assert.deepEqual(original,before);
  for (const f of [{...original,code:new Uint8Array(262145)}, {...original,relocs:[{offset:-1}]},
    {...original,relocs:Array(16385).fill({offset:0})}]) assert.equal(lower(f),f);
});

test('ordered, empty and late-inverted relocation lists produce the same rewritten body', () => {
  const [hint,first,second] = original.relocs;
  const reference = lower(original);
  for (const relocs of [[],[hint],[first,hint],[first,second,hint],[first,hint,second]]) {
    const fragment = {...original,relocs};
    const before = structuredClone(fragment);
    const result = lower(fragment);
    assert.deepEqual(result.code,reference.code);
    assert.deepEqual(result.relocs,relocs.map(r => reference.relocs[original.relocs.indexOf(r)]));
    assert.deepEqual(fragment,before);
  }
});

test('invalid offsets after ordered or inverted sites are refused before calling the worker', () => {
  const [hint,first] = original.relocs;
  const rewrite = createBatch(module);
  for (const prefix of [[first,hint],[hint,first]]) {
    for (const bad of [undefined,{offset:0.5},{offset:input.length},{offset:-1}]) {
      const fragment = {...original,relocs:[...prefix,bad]};
      assert.equal(rewrite(fragment),fragment);
    }
  }
  assert.notEqual(rewrite(original),original);
});

test('a compacted branch keeps the sibling loop, budget depths and duplicate hints', () => {
  // Three entries. The first selects the second or third. The second
  // jumps to itself. Only its budget exit crosses the added loop label.
  const head = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127,
    32,0,45,0,1,65,2,113,4,64,65,1,15,11,32,0,40,2,4,33,56,32,0,40,2,4,33,57,
    32,0,40,2,12,33,58,2,64,3,64,2,64,2,64,2,64,2,64,
    32,56,65,4,107,65,2,120,14,3,0,1,2,3,11];
  const arm = pc => [32,0,65,pc,33,57,26];
  const charge = label => [32,0,32,8,54,2,20,32,57,33,56,32,58,65,2,107,34,58,65,0,76,13,label];
  const to8 = [32,56,65,8,70,13,0];
  const first = [...head,65,1,4,64,...arm(12),5,...arm(8),11,...charge(4)];
  const next = [...first,...to8,32,56,65,12,70,13,1,65,0,33,63,12,3,11];
  const second = [...next,...arm(8),...charge(3)];
  const end = [12,2,11,1,11,11,11,65,0,11];
  const code = Uint8Array.of(...second,65,0,33,63,...end);
  const body = [...head,65,1,4,64,65,12,33,57,5,65,8,33,57,11,...charge(4)];
  const redirected = [...body,...to8,12,1,11];
  const loop = [...redirected,3,64,...arm(8),...charge(4)];
  const expected = Uint8Array.of(...loop,65,0,33,63,12,0,11,...end);
  for (const hints of [[],[first.length-2,second.length-2,second.length-2]]) {
    const f = {code,relocs:hints.map((offset,i) => ({offset,i}))};
    const before = structuredClone(f);
    const result = lower(f);
    assert.deepEqual(result.code,expected);
    assert.deepEqual(result.relocs,f.relocs.map(({i}) => ({offset:(i ? loop : body).length-2,i})));
    assert.deepEqual(f,before);
  }
  // A relocation in the self-target invalidates repeat only.
  const result = lower({code,relocs:[{offset:next.length+3}]});
  assert.deepEqual(result.code,Uint8Array.of(...redirected,...code.slice(next.length)));
  assert.deepEqual(result.relocs,[{offset:redirected.length+3}]);
});

function pipeline(assemble,edit = lower,direct) {
  const stats = {rewritten:0,direct:0,fallbacks:0};
  const controller = new AbortController();
  const compiler = composeCompiler(edit,direct,{signal:controller.signal,stats,assemble});
  return {stats,controller,compiler};
}

test('only queued bytes count, and direct and batch edits are independent', async () => {
  const {stats,compiler} = pipeline(wasm,lower,{lower:(_,rows) => [{...rows[0]}]});
  const bytes = await compiler.assemble([original]);
  compiler.queued(bytes.slice());
  assert.deepEqual(stats,{rewritten:0,direct:0,fallbacks:0});
  compiler.queued(bytes);
  compiler.queued(bytes);
  assert.deepEqual(stats,{rewritten:1,direct:1,fallbacks:0});
});

test('invalid output, worker trap or assembly rejection retries untouched C++ once and retires edits', async () => {
  for (const fault of ['invalid','trap','reject']) {
    const claims = [original];
    let edits = 0, retries = 0;
    const {stats,compiler} = pipeline(async rows => {
      if (rows === claims) { ++retries; return wasm(); }
      if (fault === 'reject') throw Error('Rejected');
      return Uint8Array.of(0);
    },f => {
      ++edits;
      if (fault === 'trap') throw new WebAssembly.RuntimeError('trap');
      return lower(f);
    });
    for (let i = 0; i < 2; ++i) compiler.queued(await compiler.assemble(claims));
    assert.equal(edits,1);
    assert.equal(retries,2);
    assert.deepEqual(stats,{rewritten:0,direct:0,fallbacks:1});
  }
});

test('cancellation prevents retry and unsupported identities never fetch compiler code', async () => {
  let calls = 0;
  const {compiler,controller} = pipeline(() => { ++calls; controller.abort(); return wasm(); });
  await assert.rejects(compiler.assemble([original]),{name:'AbortError'});
  assert.equal(calls,1);
  for (const key of [{},{compilerVersion:0x72e00026,codegenMask:0x48270000,layout:0x9ad4b883},
    {compilerVersion:0x72e00025,codegenMask:0x48270000,layout:0x225b3795}])
    await assert.rejects(loadCompiler(key,new AbortController().signal),/Unrecognized/);
});
