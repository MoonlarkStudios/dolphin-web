// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {bindExecution,installExecutionMarkers,readExecutionMarkers} from './execution.mjs';

const origin = 'http://localhost:32000', version = '4.2.3-17';
const prefix = 'data/cores/dolphin-webgpu/compiler/';
const locals = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127];

function fixture(t) {
  const old = process.env.ROMD_IMAGE_PORT;
  process.env.ROMD_IMAGE_PORT = '32123';
  t.after(() => {
    if (old === undefined) delete process.env.ROMD_IMAGE_PORT;
    else process.env.ROMD_IMAGE_PORT = old;
    delete globalThis.__dolphinRcExecution;
    delete globalThis.window;
  });
  const files = {}, sources = new Map(), routes = new Map();
  for (const name of ['index.js','direct/emit.js']) {
    const bytes = readFileSync(new URL('../../browser/compiler/'+name,import.meta.url));
    files[prefix+name] = createHash('sha256').update(bytes).digest('hex');
    sources.set('http://127.0.0.1:32123/dolphin/'+version+'/'+prefix+name,bytes);
  }
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.deepEqual(options,{redirect:'error',credentials:'omit'});
    assert.ok(sources.has(url));
    return new Response(sources.get(url));
  });
  const page = {route:(url,handler) => routes.set(url,handler)};
  const frame = {page:() => page,evaluate:fn => fn()};
  async function serve() {
    assert.equal(routes.size,2);
    for (const [url,handler] of routes) {
      await handler({request:() => ({url:() => url,method:() => 'GET'}),
        fulfill:({body,headers}) => {
          assert.equal(headers['cache-control'],'no-store');
          assert.ok(body.includes(url.endsWith('/emit.js') ? 'executionSites:' :
            'await assemble(mark(claims,rewritten,final))'));
        }});
    }
  }
  return {page,frame,routes,serve,files};
}

function link(code,memory) {
  const size = n => n < 128 ? [n] : [128 | (n & 127), ...size(n >>> 7)];
  const section = (id,data) => [id,...size(data.length),...data];
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
    ...section(1,[1,96,1,127,0]),
    ...section(2,[1,1,109,1,109,2,3,1,1]),
    ...section(3,[1,0]),...section(7,[1,1,102,0,0]),
    ...section(10,[1,...size(code.length),...code]));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes),{m:{m:memory}}).exports.f;
}

test('only execution increments the five bins and relocations move with their instructions',async t => {
  const {page,frame,serve,files} = fixture(t);
  await installExecutionMarkers(page,origin,version,files);
  await assert.rejects(readExecutionMarkers(frame));
  await serve();
  const memory = new WebAssembly.Memory({initial:1,maximum:1,shared:true});
  const core = {HEAPU8:new Uint8Array(memory.buffer),_malloc:size => size === 40 ? 4096 : 0};
  globalThis.window = {EJS_emulator:{Module:core}};
  const mark = bindExecution(core);
  const body = [...locals,2,64,2,64,2,64,32,0,65,3,70,13,0,32,0,65,2,70,4,64];
  const interpreted = body.length;
  body.push(32,0,32,58,26,26,15,11,32,0,4,64);
  const cold = body.length;
  body.push(5,11,12,2,11);
  const fallback = body.length;
  body.push(1,11,11,11);
  const direct = {code:Uint8Array.from(body),relocs:[{kind:'hint',offset:fallback}],
    executionSites:[cold+1,cold,interpreted,fallback]};
  const batch = {code:Uint8Array.of(...locals,32,0,26,11),relocs:[]};
  const [paired,only] = mark([{},{}],[{},batch],[direct,batch]);
  assert.equal(paired.relocs[0].offset,fallback+paired.code.length-body.length);
  assert.equal(direct.relocs[0].offset,fallback);
  const run = link(paired.code,memory);
  const entry = link(only.code,memory);
  const expected = {hot:0,cold:0,interpreted:0,fallback:0,rewritten:0};
  assert.deepEqual(await readExecutionMarkers(frame),expected);
  for (const [i,key] of Object.keys(expected).entries()) {
    if (i === 4) entry(0);
    else run(i);
    ++expected[key];
    assert.deepEqual(await readExecutionMarkers(frame),expected);
  }
  assert.throws(() => bindExecution(core));
  await assert.rejects(readExecutionMarkers(frame));
});

test('verify both original assets before installing any route and reject other origins',async t => {
  const {page,routes,files} = fixture(t);
  await assert.rejects(installExecutionMarkers(page,'https://example.org',version,files));
  files[prefix+'direct/emit.js'] = '0'.repeat(64);
  await assert.rejects(installExecutionMarkers(page,origin,version,files));
  assert.equal(routes.size,0);
});

test('reject repeated installation, unsafe counters and duplicate asset requests',async t => {
  const {page,frame,routes,serve,files} = fixture(t);
  await installExecutionMarkers(page,origin,version,files);
  await assert.rejects(installExecutionMarkers(page,origin,version,files));
  await serve();
  frame.evaluate = () => [0,0,0,0,2**53];
  await assert.rejects(readExecutionMarkers(frame));
  frame.evaluate = () => [1,2,3,4,5];
  await readExecutionMarkers(frame);
  frame.evaluate = () => [1,2,2,4,5];
  await assert.rejects(readExecutionMarkers(frame));
  const [handler] = routes.values();
  assert.equal(await handler({abort:() => 'refused'}),'refused');
  await assert.rejects(readExecutionMarkers(frame));
});
