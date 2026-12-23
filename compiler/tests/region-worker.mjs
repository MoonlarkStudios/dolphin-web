// SPDX-License-Identifier: GPL-2.0-or-later
// Check the integrated release pipeline with synthetic Wasm fragments.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const target = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL('../target',import.meta.url));
const worker = new WebAssembly.Module(readFileSync(join(target,'wasm32-unknown-unknown/release/region_worker.wasm')));

test('only the bounded batch API and its two imports are callable', () => {
  assert.deepEqual(WebAssembly.Module.imports(worker).map(i => [i.module,i.name,i.kind]).sort(),
    [['region','publish','function'],['region','read','function']]);
  assert.deepEqual(WebAssembly.Module.exports(worker).filter(e => e.kind === 'function'),
    [{name:'batch_v1',kind:'function'}]);
});

function runner() {
  let request;
  const region = {
    read(code,offsets) {
      assert.equal(request.address,undefined);
      request.address = [code,offsets];
      const {input,sites} = request;
      assert.ok(code > 0 && offsets > 0 && offsets % 4 === 0);
      assert.ok(code+input.length <= offsets || offsets+sites.length*4 <= code);
      new Uint8Array(memory.buffer,code,input.length).set(input);
      new Uint32Array(memory.buffer,offsets,sites.length).set(sites);
    },
    publish(code,n,offsets,...counts) {
      assert.deepEqual([code,offsets],request.address);
      const bytes = new Uint8Array(memory.buffer,code,n).slice();
      const sites = new Uint32Array(memory.buffer,offsets,request.sites.length).slice();
      request.results.push({bytes,sites,counts});
    }
  };
  const {batch_v1:batch,memory} = new WebAssembly.Instance(worker,{region}).exports;
  assert.equal(batch.length,2);
  const buffer = memory.buffer;
  assert.ok(buffer instanceof ArrayBuffer);
  return (input,sites) => {
    request = {input,sites,results:[]};
    const mask = batch(input.length,sites.length);
    assert.equal(memory.buffer,buffer);
    return {...request,mask};
  };
}

const load = [32,0,40,2,20,33,8];
const assign = [65,1,33,8];
const header = [1,39,127];
const predicate = [65,1,32,1,65,128,128,128,128,120,115,65,255,255,255,255,123,113,65,252,255,255,11,77,113];

test('one read, ordered intermediate publications, and exact relocation mapping', () => {
  const run = runner();
  const input = Uint8Array.of(...header,...predicate,26,...load,...assign,11);
  const {mask,results} = run(input,[input.length-5,input.length-5,input.length-1]);
  assert.equal(mask,3);
  assert.equal(results.length,2);
  const [guard,register] = results;
  assert.deepEqual(guard.counts,[0,0,5,0,1,0,0,0,0,0,0,0,0]);
  assert.deepEqual(register.counts,[1,0,guard.bytes.length-12,0,0,0,0,0,0,0,0,0,0]);
  assert.ok(register.bytes.length < guard.bytes.length && guard.bytes.length < input.length);
  assert.deepEqual([...guard.bytes.slice(-12)],[...load,...assign,11]);
  assert.deepEqual([...register.bytes],[...guard.bytes.slice(0,-12),...assign,11]);
  for (const {sites,bytes} of results)
    assert.deepEqual([...sites],[bytes.length-5,bytes.length-5,bytes.length-1]);
});

test('thresholds, malformed input and refusal leave no stale publication', () => {
  const run = runner();
  for (const [bytes,count] of [[15,0],[4096,256],[4097,0],[15,257],[32768,2048],[32769,0],[15,2049],[262144,16384]]) {
    const input = new Uint8Array(bytes).fill(1);
    input.set([...header,...load,...assign]);
    input[bytes-1] = 11;
    const {mask,results} = run(input,Array(count).fill(bytes-1));
    assert.equal(mask,2);
    assert.equal(results.length,1);
    assert.equal(results[0].bytes.length,bytes-7);
    assert.ok(results[0].sites.every(site => site === bytes-8));
    input[bytes-1] = 1;
    assert.deepEqual(run(input,[]).results,[]);
  }
  for (const [length,count] of [[0,0],[1,16385],[262145,0],[0xffffffff,0xffffffff]]) {
    const result = run({length},{length:count});
    assert.equal(result.mask,0);
    assert.equal(result.address,undefined);
    assert.deepEqual(result.results,[]);
  }
});
