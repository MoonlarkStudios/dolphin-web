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
