// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {traceValidation, validateReplayWorker} from './display-validation.mjs';

const source = `
const direct = true, reportSwaps = true, stopped = false, wgpuReplayFatal = null;
const renderGpu = {device:dev};
function recordRendererError(kind, message) {}
function submit() {
  dev.pushErrorScope("validation");
  return dev.popErrorScope();
}
function pipeline() {
  renderGpu.device.pushErrorScope("validation");
  return renderGpu.device.popErrorScope();
}
function variant() {
  renderGpu.device.pushErrorScope("validation");
  return renderGpu.device.popErrorScope();
}
function endPass() {
  let splitFailed = false;
  try { throw Error('end'); } catch (e) { splitFailed = true; }
}
async function dispatch(data) {
  switch (data.type) {
    case 'presentation-barrier': break;
  }
}
`;

function replay() {
  const self = {};
  const dev = {pushErrorScope:kind => assert.equal(kind, 'validation'), popErrorScope:() => dev.next};
  const worker = runInNewContext(traceValidation(source) +
    '\n({submit, pipeline, variant, endPass, dispatch, recordRendererError})', {self, dev});
  const barrier = () => new Promise((resolve, reject) => {
    worker.dispatch({type:'split-validation', reply:{postMessage:resolve, close() {}}}).catch(reject);
  });
  return {dev, self, worker, barrier};
}

test('barrier awaits every outstanding scope once and excludes subsequent submissions', async () => {
  const {dev, worker, barrier} = replay();
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  dev.next = a.promise;
  assert.equal(worker.submit(), a.promise);
  dev.next = b.promise;
  assert.equal(worker.pipeline(), b.promise);
  let finished = false;
  const reply = barrier().then(n => { finished = true; return n; });
  dev.next = new Promise(() => {});
  worker.variant();
  b.resolve(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  a.resolve(null);
  assert.equal(await reply, 2);
});

test('late validation errors and rejected scopes invalidate this and subsequent reports', async () => {
  for (const key of ['submit', 'pipeline', 'variant']) {
    for (const rejected of [true, false]) {
      const {dev, worker, barrier} = replay();
      const task = Promise.withResolvers();
      dev.next = task.promise;
      worker[key]();
      const reply = barrier();
      if (rejected) task.reject(Error('scope failed'));
      else task.resolve({message:'validation error'});
      assert.equal(await reply, 0);
      dev.next = Promise.resolve(null);
      await worker.submit();
      assert.equal(await barrier(), 0);
    }
  }
});

test('missing scopes, unbalanced pushes, op exceptions and pass failures fail closed', async () => {
  for (const kind of ['empty', 'unbalanced', 'op', 'validation', 'end', 'renderer']) {
    const {dev, self, worker, barrier} = replay();
    dev.next = Promise.resolve(null);
    if (kind !== 'empty') await worker.submit();
    if (kind === 'unbalanced') {
      dev.popErrorScope = () => { throw Error('pop'); };
      assert.throws(() => worker.submit(), /pop/);
    }
    if (kind === 'op') self._webGpuExecErr = true;
    if (kind === 'validation') self._wgValErr = true;
    if (kind === 'end') worker.endPass();
    if (kind === 'renderer') worker.recordRendererError('validation', 'failure');
    assert.equal(await barrier(), 0);
  }
});

test('require all known validation sites and a single worker handler', () => {
  for (const changed of [source.replace('dev.popErrorScope()', 'null'), source + source,
    source + 'other.popErrorScope();', source.replace('presentation-barrier', 'other')])
    assert.throws(() => traceValidation(changed), /validation/);
});

test('only a positive worker reply is accepted; no worker and a stalled worker fail', async () => {
  const invoke = worker => {
    const frame = {contentWindow:{replayWorker:worker}};
    return runInNewContext('(' + validateReplayWorker.toString() + ')()', {
      document:{querySelector:() => frame}, MessageChannel, clearTimeout,
      setTimeout:callback => setTimeout(callback, 100)
    });
  };
  const worker = {postMessage(data, transfer) {
    assert.equal(data.type, 'split-validation');
    assert.equal(transfer[0], data.reply);
    const port = structuredClone(data.reply, {transfer});
    port.postMessage(this.scopes);
    port.close();
  }};
  assert.equal(await invoke({...worker, scopes:123}), 123);
  for (const scopes of [0, -1, null, 0.5, true])
    await assert.rejects(invoke({...worker, scopes}), /validation failed/);
  await assert.rejects(invoke(undefined), /Missing direct/);
  await assert.rejects(invoke({postMessage() {}}), /timed out/);
});
