// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {regionWarmup} from '../../browser/region-warmup.js';
import {scheduledLeadMs} from '../../emulatorjs/translation-pacing.js';
import {studyWarmup,warmupEvidence,warmupSource} from './delayed-warmup.mjs';

const source = readFileSync(new URL('../../browser/region-session.js',import.meta.url),'utf8');

test('only the arm changes in the verified session, and source drift refuses interception',() => {
  const off = warmupSource(source,'off');
  assert.equal(off.replace("'off',() => {","'delayed',() => {"),warmupSource(source,'delayed'));
  for (const malformed of ['',source+source,source.replace('warmup.close,','noop,')])
    assert.throws(() => warmupSource(malformed,'off'));
  for (const arm of [undefined,null,'active',true]) assert.throws(() => warmupSource(source,arm));
});

test('real session counts qualifying offers and closes the original worker at preparation end',async () => {
  for (const arm of ['off','delayed']) {
    const code = warmupSource(source,arm).replace(/^import .*;$/gm,'').replace('export function','function');
    const stats = {active:true,epoch:1,appliedEpoch:1,firstAppliedAt:20};
    const packet = {_startTime:1,_duration:0.030};
    const ctx = {sources:{1:{audioQueue:[packet]}},audioCtx:{state:'running',currentTime:1}};
    const core = {presentation:{stats},AL:{currentCtx:ctx}};
    const document = {hidden:false};
    let now = 5020, starts = 0, stops = 0;
    const worker = {postMessage(bytes,transfer) {
      const copy = structuredClone(bytes,{transfer});
      assert.deepEqual([...copy],[1,2]);
      this.onmessage({data:true});
    },terminate() { ++stops; }};
    const factory = runInNewContext(code+'\nregionSession',{
      scheduledLeadMs,AbortController,window:{EJS_emulator:{Module:core}},document,
      performance:{now:() => now},regionWarmup:signal => regionWarmup(signal,() => { ++starts; return worker; })
    });
    const bytes = Uint8Array.of(1,2);
    let resolve;
    const enabled = new Promise(done => { resolve = done; });
    const session = factory(() => false,async (_signal,_access,w) => {
      await Promise.resolve();
      stats.appliedEpoch = 0;
      w.offer(bytes);
      stats.appliedEpoch = 1;
      --now;
      w.offer(bytes);
      ++now;
      packet._duration = 0.016;
      w.offer(bytes);
      packet._duration = 0.030;
      w.offer(bytes);
      ctx.audioCtx.state = 'suspended';
      w.offer(bytes);
      ctx.audioCtx.state = 'running';
      packet._duration = 0;
      w.offer(bytes);
      return {done:{total:6,compiled:6,deferred:0,refused:0},stale:0,
        totals:{modules:6,declined:0,invalid:0,warmed:w.completed()}};
    },resolve);
    session.stopWarmup();
    await enabled;
    const status = session.metrics();
    assert.equal(status.state,'ready');
    const report = warmupEvidence(arm,{...status,restored:true,warmupAnchor:true});
    assert.deepEqual([report.awaitingAck,report.early,report.unavailable,report.low,report.eligible],[1,1,2,1,1]);
    assert.equal(report.completedAny,arm === 'delayed');
    assert.equal(report.firstMs,arm === 'off' ? null : 5000);
    session.close();
    assert.deepEqual([starts,stops],arm === 'off' ? [0,0] : [1,1]);
    assert.deepEqual([...bytes],[1,2]);
  }
});

test('deferral preserves queue and byte limits and cannot restart on reset or abort',() => {
  for (const action of ['reset','abort']) {
    const controller = new AbortController();
    let calls = 0, stops = 0;
    const worker = {postMessage() { ++calls; },terminate() { ++stops; }};
    const warm = studyWarmup(regionWarmup(controller.signal,() => worker),'delayed',
      () => ({elapsed:5000,lead:17}),controller.signal);
    warm.restore();
    warm.offer(new Uint8Array((16<<20)+1));
    assert.equal(calls,0);
    for (let i = 0; i < 17; ++i) warm.offer(Uint8Array.of(i));
    assert.equal(calls,16);
    if (action === 'reset') warm.restore();
    else controller.abort();
    worker.onmessage({data:true});
    warm.offer(Uint8Array.of(17));
    warm.close();
    assert.deepEqual([calls,stops,warm.completed()],[16,1,0]);
    assert.equal(warm.report().closed,true);
  }
});

test('distinguish no exposure from missing or impossible warmup evidence',() => {
  const s = {arm:'delayed',closed:true,restored:true,early:1,low:1,eligible:1,
    beforeRestore:0,invalid:0,awaitingAck:0,unavailable:0,
    forwarded:1,firstMs:5000,firstLeadMs:17};
  const row = {restored:true,warmupAnchor:true,modules:3,warmed:0,warmupStudy:s};
  const report = warmupEvidence('delayed',row);
  assert.ok(report.attempted && !report.completedAny);
  for (const changes of [{closed:false},{restored:false},{early:-1},{eligible:0},{firstLeadMs:16},
    {firstMs:4999},{firstMs:NaN},{forwarded:0},{low:0},{arm:'off'},{invalid:1},{beforeRestore:1}])
    assert.throws(() => warmupEvidence('delayed',{...row,warmupStudy:{...s,...changes}}));
  for (const changes of [{warmupStudy:null},{modules:4},{warmed:2},{restored:false},{warmupAnchor:false}])
    assert.throws(() => warmupEvidence('delayed',{...row,...changes}));
});
