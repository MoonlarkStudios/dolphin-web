// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {verifyWorker,workerFiles,workerSource} from './worker-rewrite.mjs';

const input = readFileSync(new URL('../../browser/compiler/index.js',import.meta.url),'utf8');
const minimal = Uint8Array.of(0,97,115,109,1,0,0,0);

function fixture(arm,reply) {
  const source = workerSource(workerFiles[0],input,arm);
  const window = {}, calls = [], stats = {rewritten:0,direct:0,fallbacks:0};
  const controller = new AbortController();
  const create = runInNewContext(source.slice(source.indexOf('export function composeCompiler'))
    .replace('export function','function')+'\ncomposeCompiler',{window,Uint8Array,WebAssembly});
  const raw = {}, edit = {}, replacement = {}, batch = {};
  const direct = {hasDraft:([f]) => f.direct,lower:([f],next) => f.direct ? [replacement] : next};
  async function assemble([body],module) {
    calls.push(module ? 'worker' : body === raw ? 'original' : body === edit ? 'page' : 'direct');
    if (!module) return minimal.slice();
    assert.equal(module,batch);
    assert.equal(body,raw);
    return reply ? reply(controller) : {bytes:minimal.slice(),rewritten:1};
  }
  const compiler = create(() => edit,direct,{signal:controller.signal,stats,assemble},batch);
  const first = {modules:2,compiler:stats,rejected:0,refused:0,assemblyFallback:false};
  return {compiler,first,raw,calls,report:window.workerReport};
}

test('the worker screen keeps direct proofs local and credits changes only on queueing',async () => {
  for (const arm of ['same','move','check']) {
    const {compiler,first,raw,calls,report} = fixture(arm);
    const a = await compiler.assemble([raw]);
    const b = await compiler.assemble([{direct:true}]);
    assert.equal(first.compiler.rewritten,0);
    for (const bytes of [a,b,a]) compiler.queued(bytes);
    assert.equal(first.compiler.rewritten,2);
    assert.equal(first.compiler.direct,1);
    const route = arm === 'same' ? ['page'] : arm === 'move' ? ['worker'] : ['worker','page'];
    assert.deepEqual(calls,[...route,'direct']);
    const audit = verifyWorker(first,arm,report());
    assert.equal(audit.matched,Number(arm === 'check'));
    assert.throws(() => verifyWorker({...first,assemblyFallback:true},arm,report()));
    assert.throws(() => verifyWorker(first,arm,{...report(),moved:10}));
    assert.throws(() => verifyWorker(first,arm,{...report(),matched:3}));
  }
});

test('reject transport fallback, invalid bytes, mismatched counts and nonidentical output',async () => {
  for (const reply of [minimal,{bytes:minimal,rewritten:2},{bytes:Uint8Array.of(1),rewritten:1},
    {bytes:minimal,rewritten:0},{bytes:Uint8Array.of(...minimal,0,1,0),rewritten:1}]) {
    const {compiler,first,raw,calls} = fixture('check',() => reply);
    assert.deepEqual(await compiler.assemble([raw]),minimal);
    assert.equal(first.compiler.fallbacks,1);
    await compiler.assemble([raw]);
    assert.deepEqual(calls.slice(-2),['original','original']);
  }
});

test('abort prevents publication and changed sources refuse instrumentation',async () => {
  const {compiler,first,raw,calls} = fixture('move',controller => controller.abort());
  await assert.rejects(compiler.assemble([raw]),{name:'AbortError'});
  assert.equal(first.compiler.fallbacks,0);
  assert.deepEqual(calls,['worker']);
  assert.throws(() => workerSource(workerFiles[0],input+input,'same'));
  assert.throws(() => workerSource(workerFiles[0],input,'unexpected'));
  for (const name of workerFiles) assert.throws(() => workerSource(name,'','move'));
});
