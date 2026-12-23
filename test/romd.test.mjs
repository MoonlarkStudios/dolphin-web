// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizePresentation} from './presentation.mjs';
import {runInNewContext} from 'node:vm';
import {observeSubmissions,windowCount} from './romd/playback.mjs';
import './romd/session.test.mjs';
import './romd/manifest-retry.test.mjs';
import './romd/discovery-retry.test.mjs';
import './romd/diagnostics.test.mjs';
import './romd/playback.test.mjs';
import './romd/pacing.test.mjs';
import './romd/delayed-warmup.test.mjs';
import './romd/batch-slicing.test.mjs';
import './romd/worker-rewrite.test.mjs';
import './romd/execution.test.mjs';
import './romd/transition-vi.test.mjs';
import './romd/transition.test.mjs';
import './romd/transition-samples.test.mjs';
import './romd/transition-cpu.test.mjs';

test('ROMD playback durations use whole 30-second windows',() => {
  assert.equal(windowCount(),1);
  assert.deepEqual(['120','900','1800','3600'].map(windowCount),[4,30,60,120]);
  for (const value of ['30s','',null,'0','1','3650']) assert.throws(() => windowCount(value));
});

test('submission barriers retain the next window and detach only after the final drain',async () => {
  let now = 0, handler, detached = false, drains = 0;
  const window = {};
  runInNewContext('(' + observeSubmissions + ')()',{
    window,performance:{timeOrigin:1000,now:() => now}
  });
  const display = window.enduranceDisplay({presentation:{
    observe(callback) { handler = callback; return () => { detached = true; }; },
    async flush() {
      assert.equal(detached,false);
      if (!drains++) handler('new',1011);
    }
  }});
  handler('new',1010);
  now = 10;
  display.finishWindow();
  const first = await window.finishSubmissions();
  assert.equal(first.frames.length,1);
  assert.equal(first.frames[0].at,1010);
  assert.equal(first.mainThread,null);
  now = 20;
  display.finishWindow();
  display.stop();
  const second = await window.finishSubmissions();
  assert.equal(second.from,first.to);
  assert.equal(second.frames.length,1);
  assert.equal(second.frames[0].at,1011);
  assert.ok(detached);
  assert.equal(window.finishSubmissions,undefined);
});

test('the submission probe reports long tasks and releases both observers on barrier failure',async () => {
  const window = {};
  let now = 0, disconnected = false, detached = false;
  class PerformanceObserver {
    static supportedEntryTypes = ['longtask'];
    observe({type}) { assert.equal(type,'longtask'); }
    takeRecords() { return [{startTime:10,duration:75},{startTime:105,duration:130}]; }
    disconnect() { disconnected = true; }
  }
  runInNewContext('(' + observeSubmissions + ')()',{
    window,PerformanceObserver,performance:{timeOrigin:1000,now:() => now}
  });
  const display = window.enduranceDisplay({presentation:{
    observe() { return () => { detached = true; }; },
    async flush() { if (now > 100) throw Error('failed flush'); }
  }});
  now = 100;
  display.finishWindow();
  const {mainThread} = await window.finishSubmissions();
  assert.equal(mainThread.longTasks,1);
  assert.equal(mainThread.longestMs,75);
  assert.ok(!disconnected && !detached);
  now = 200;
  display.finishWindow();
  await assert.rejects(window.finishSubmissions(), /failed flush/);
  assert.ok(disconnected && detached);
});

test('extended presentation tails cover both boundaries and ignore repeated or late submissions',() => {
  const frames = [{at:5,kind:'new'},{at:15,kind:'new'},{at:40,kind:'repeat'},{at:120,kind:'new'}];
  const sample = {from:0,to:100,frames};
  const result = summarizePresentation(sample,{extended:true});
  assert.equal(result.p50Ms,10);
  assert.equal(result.p999Ms,85);
  assert.equal(result.repeat,1);
  assert.equal(result.new,2);
  assert.equal(result.longestStartMs,15);
  assert.equal(result.repeatsDuringLongest,1);
  assert.equal(result.longestSubmissionMs,60);
  assert.equal(summarizePresentation(sample).p50Ms,undefined);
});

test('repeated pictures count as submissions without ending the fresh-picture gap',() => {
  const frames = ['new','repeat','repeat','repeat','new','new'].map((kind,i) => ({kind,at:10*(i+1)}));
  const result = summarizePresentation({from:0,to:70,frames},{extended:true});
  assert.equal(result.longestMs,40);
  assert.equal(result.longestStartMs,10);
  assert.equal(result.repeatsDuringLongest,3);
  assert.equal(result.longestSubmissionMs,10);
});
