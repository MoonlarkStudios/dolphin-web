// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setImmediate as turn} from 'node:timers/promises';
import {test} from 'node:test';
import {startWasmTrace} from './wasm-trace.mjs';

function harness({fail,categories = ['v8.wasm'],end = done => done(false)} = {}) {
  const calls = [], session = new EventEmitter();
  const done = dataLossOccurred => session.emit('Tracing.tracingComplete',{dataLossOccurred});
  const batch = value => session.emit('Tracing.dataCollected',{value});
  function record(name) {
    calls.push(name);
    if (name === fail) throw Error('private browser detail');
  }
  session.send = async (method,params) => {
    record(method);
    if (method === 'Tracing.getCategories') return {categories};
    if (method === 'Tracing.start') session.options = params;
    if (method === 'Tracing.end') await end(done,batch);
  };
  session.detach = async () => record('detach');
  const browser = {async newBrowserCDPSession() {
    record('open');
    return session;
  }};
  function closed() {
    assert.equal(calls.filter(name => name === 'detach').length,1);
    assert.equal(session.listenerCount('Tracing.dataCollected'),0);
    assert.equal(session.listenerCount('Tracing.tracingComplete'),0);
  }
  return {start:(collect = () => {}) => startWasmTrace(browser,collect),calls,batch,done,session,closed};
}

test('finish waits for the last event and ordered asynchronous collector work',async () => {
  const captured = [];
  const h = harness({end:(done,batch) => {
    setImmediate(() => {
      batch([2,3]);
      done(false);
    });
  }});
  const trace = await h.start(async ({value}) => {
    await turn();
    captured.push(...value);
  });
  assert.deepEqual(h.session.options,{categories:'-*,v8.wasm,blink.user_timing',transferMode:'ReportEvents'});
  h.batch([1]);
  const finished = trace.finish();
  await Promise.all([finished,trace.stop()]);
  assert.deepEqual(captured,[1,2,3]);
  await assert.rejects(trace.finish(),/closed/);
  await trace.stop();
  h.batch([4]);
  assert.deepEqual(captured,[1,2,3]);
  assert.deepEqual(h.calls,['open','Tracing.getCategories','Tracing.start','Tracing.end','detach']);
  h.closed();
});

test('synchronous completion, data loss and invalid or premature events are distinguished',async () => {
  for (const [mode,pattern] of [['ok'],['loss',/Lost/],['early',/Invalid/],
    ['repeat',/Invalid/],['malformed',/Invalid/]]) {
    const h = harness({end:(done,batch) => {
      if (mode === 'malformed') batch(null);
      done(mode === 'loss');
      if (mode === 'repeat') done(false);
    }});
    const trace = await h.start();
    if (mode === 'early') h.done(false);
    if (pattern) await assert.rejects(trace.finish(),pattern);
    else await trace.finish();
    await trace.stop();
    h.closed();
  }
});

test('collector failures stay private and still drain the trace',async () => {
  for (const collect of [() => { throw Error('private collector detail'); },
    async () => { throw Error('private collector detail'); }]) {
    const h = harness();
    const trace = await h.start(collect);
    h.batch([1]);
    await assert.rejects(trace.finish(),/^Error: Invalid Wasm trace or collector failure$/);
    assert.ok(h.calls.includes('Tracing.end'));
    await trace.stop();
    h.closed();
  }
});

test('unsupported categories and protocol failures detach without exposing CDP details',async () => {
  const unsupported = harness({categories:['blink.user_timing']});
  await assert.rejects(unsupported.start(),/category/);
  assert.deepEqual(unsupported.calls,['open','Tracing.getCategories','detach']);
  unsupported.closed();
  for (const fail of ['open','Tracing.getCategories','Tracing.start','Tracing.end','detach']) {
    const h = harness({fail});
    let trace;
    await assert.rejects(async () => {
      trace = await h.start();
      await trace.finish();
    },/^Error: Wasm trace failed at (session|category query|start|flush|detach)$/);
    await trace?.stop();
    if (fail !== 'open') h.closed();
  }
});

test('stop is idempotent even if aborting a failed measurement',async () => {
  const h = harness({fail:'Tracing.end'});
  const trace = await h.start();
  await Promise.all([trace.stop(),trace.stop()]);
  await assert.rejects(trace.finish(),/closed/);
  assert.equal(h.calls.filter(name => name === 'Tracing.end').length,1);
  h.closed();
});

test('a missing completion cannot leave the browser session open',async t => {
  const h = harness({end:() => {}});
  const trace = await h.start();
  t.mock.timers.enable({apis:['setTimeout']});
  const result = trace.finish();
  await turn();
  t.mock.timers.tick(10000);
  await assert.rejects(result,/timeout at flush/);
  await trace.stop();
  h.closed();
});
