// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {batchSource,verifyBatchStages} from './batch-slicing.mjs';

// Exercise the transformed wrapper with independent wall and guest work.
// The assembler sees only the completed batch even when the page yields.
function trial(sliced,{cancel = false,refuse = false,unchanged = false} = {}) {
  const path = new URL('../../browser/compiler/index.js',import.meta.url);
  const text = readFileSync(path,'utf8');
  const checked = batchSource(text,sliced);
  assert.throws(() => batchSource(text+text,sliced));
  assert.throws(() => batchSource(text.replace('claims.map(lower)','[]'),sliced));
  let now = 0;
  const calls = [];
  const controller = new AbortController();
  const scope = {window:{},performance:{now:() => now},yieldToEventLoop:async () => {
    calls.push('yield');
    now += 3;
    if (cancel) controller.abort();
  }};
  const run = checked.slice(checked.indexOf('const probe = '),checked.indexOf("import {createBatch}")) +
    checked.slice(checked.indexOf('export function composeCompiler')).replace('export function','function');
  runInNewContext(run,scope);
  const stats = {rewritten:0,direct:0,fallbacks:0};
  const input = [1,2,3,4,5];
  const output = new Uint8Array([0,97,115,109,1,0,0,0]);
  const compiler = scope.composeCompiler(n => {
    calls.push(n);
    ++now;
    return unchanged ? n : n+10;
  },unchanged ? undefined : {lower(claims,lowered) {
    assert.equal(claims,input);
    assert.deepEqual(Array.from(lowered),[11,12,13,14,15]);
    calls.push('direct');
    now += 1;
    return lowered;
  }},{signal:controller.signal,stats,assemble:async rows => {
    calls.push(rows === input ? 'original' : 'rewritten');
    now += 4;
    return refuse && rows !== input ? new Uint8Array() : output;
  }});
  return {calls,stats,report:scope.window.batchReport,assemble:async () => {
    const bytes = await compiler.assemble(input);
    assert.equal(bytes,output);
    compiler.queued(bytes);
  }};
}

test('both batch probes retain order, queue only complete rewrites and exclude waits from work',async () => {
  for (const sliced of [false,true]) {
    const run = trial(sliced);
    await run.assemble();
    assert.deepEqual(run.calls,sliced ? [1,2,'yield',3,4,'yield',5,'direct','rewritten'] :
      [1,2,3,4,5,'direct','rewritten']);
    assert.deepEqual(run.stats,{rewritten:5,direct:0,fallbacks:0});
    const result = run.report(1);
    assert.equal(result.batch.ms,5);
    assert.equal(result.batch.earlyMs,4);
    assert.equal(result.batch.longestMs,sliced ? 2 : 5);
    assert.equal(result.wait.ms,sliced ? 6 : 0);
    assert.equal(result.batch.count,sliced ? 3 : 1);
    assert.equal(result.directAttempts.ms,1);
    assert.equal(result.validation.count,1);
    assert.equal(result.changedAssembly.ms,4);
    assert.equal(result.fragments,5);
    assert.equal(result.batches,1);
    const first = {assemblyFallback:false,modules:1,compiler:run.stats};
    verifyBatchStages(first,result,sliced);
    assert.throws(() => verifyBatchStages({...first,modules:2},result,sliced));
    for (const assemblyFallback of [undefined,true])
      assert.throws(() => verifyBatchStages({...first,assemblyFallback},result,sliced));
    if (sliced) {
      const late = run.report(8);
      assert.equal(late.wait.earlyStarts,0);
      assert.equal(late.wait.earlyMs,2);
      assert.throws(() => verifyBatchStages(first,late,true));
    }
    assert.throws(() => run.report(undefined));
  }
});

test('an unchanged batch bypasses changed assembly and optional direct work',async () => {
  const run = trial(true,{unchanged:true});
  await run.assemble();
  assert.equal(run.calls.at(-1),'original');
  const result = run.report(1);
  assert.equal(result.directAttempts.count,1);
  assert.equal(result.directAttempts.ms,0);
  assert.equal(result.changedAssembly.count,0);
  assert.equal(result.validation.count,0);
  assert.equal(run.stats.rewritten,0);
});

test('slicing rechecks cancellation and keeps C++ fallback on invalid output',async () => {
  const aborted = trial(true,{cancel:true});
  await assert.rejects(aborted.assemble(),{name:'AbortError'});
  assert.deepEqual(aborted.calls,[1,2,'yield']);
  assert.equal(aborted.stats.fallbacks,0);
  const failed = trial(true,{refuse:true});
  await failed.assemble();
  assert.deepEqual(failed.calls.slice(-2),['rewritten','original']);
  assert.deepEqual(failed.stats,{rewritten:0,direct:0,fallbacks:1});
});
