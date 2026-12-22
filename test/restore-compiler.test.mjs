// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {compilerWindow, restoreMarks, traceRestoreCompiler} from './restore-compiler.mjs';

const mark = (name, ts) => ({pid:8, name, cat:'blink.user_timing', ph:'I', ts});
const begin = mark(restoreMarks.start, 1000);
const end = mark(restoreMarks.end, 8000);
const task = {name:'wasm.TopTierCompilation', cat:'v8.wasm', ph:'X', pid:8, ts:1000, dur:7000, tdur:5100};

test('worker lazy compilation wall time clips and unions nested and disjoint events',() => {
  const trace = compilerWindow({pid:8,tid:7});
  const lazy = {...task,tid:7,name:'wasm.CompileLazy'};
  trace.collect({value:[{...lazy,ts:7000},{...lazy,ts:3000,dur:1000},{...lazy,dur:4000}]});
  const window = trace.interval(2000,8000);
  assert.equal(window.lazy.completed,1);
  assert.equal(window.lazy.crossing,2);
  assert.equal(window.lazyWallMs,4);
  assert.equal(window.lazyOverlaps,1);
});

test('worker intervals retain only matching thread events and never prorate CPU time',() => {
  const trace = compilerWindow({pid:8,tid:7});
  const sync = {...task,tid:7,name:'wasm.SyncCompile'};
  trace.collect({value:[sync,{...sync,pid:9},{...sync,tid:6},{...sync,ts:999}]});
  assert.deepEqual(trace.interval(999.5,8000.1).sync,
    {completed:1,crossing:1,missingClock:0,cpuMs:5.1});
  assert.equal(trace.interval(1000.5,8000).sync.crossing,2);
  trace.collect({value:[{...sync,ph:'B'},{...sync,name:'unknown'},{...sync,ts:9000}]});
  assert.deepEqual(trace.interval(999,8000).coverage,
    {topTier:0,lazy:0,sync:3,otherName:1,otherPhase:1});
  assert.throws(() => compilerWindow().interval(1000,8000),/interval/);
  assert.throws(() => trace.interval(5000,4000),/interval/);
});

test('restore compiler counts thread CPU time inside marks, ignoring enclosing and unrelated work', () => {
  const trace = compilerWindow();
  trace.collect({value:[end, task, {...task, pid:2}, {...task, ph:'B'}, {...task, ts:8000},
    {...task, ts:500, dur:500}, {...task, name:'wasm.ExecuteCompilationUnits'}]});
  trace.collect({value:[begin, {...task, ts:900}, {...task, ts:2000}, {...task, tdur:4600},
    {...task, name:'wasm.CompileLazy', tdur:undefined}, {...task, name:'wasm.SyncCompile', tdur:400}]});
  let bounds;
  assert.deepEqual(trace.finish(window => { bounds = window; }), {
    elapsedMs:7,
    topTier:{completed:2, crossing:2, missingClock:0, cpuMs:9.7},
    lazy:{completed:1, crossing:0, missingClock:1, cpuMs:null},
    sync:{completed:1, crossing:0, missingClock:0, cpuMs:0.4}
  });
  assert.deepEqual([bounds.start.ts, bounds.end.ts], [1000, 8000]);
});

test('rejects missing, duplicate, cross-process or reversed markers and invalid tasks', () => {
  for (const value of [[begin], [end], [begin, end, begin], [begin, {...end, pid:1}],
    [begin, {...end, ts:999}], [begin, end, {...task, dur:-1}]]) {
    const trace = compilerWindow();
    trace.collect({value});
    assert.throws(() => trace.finish(), /restore/);
  }
});

test('restore profiling flushes after the load and always detaches', async () => {
  for (const mode of ['normal', 'unsupported', 'loss', 'restore']) {
    const calls = [];
    const session = Object.assign(new EventEmitter(), {
      async send(method) {
        calls.push(method);
        if (method === 'Tracing.getCategories') return {categories:mode === 'unsupported' ? [] : ['v8.wasm']};
        if (method === 'Tracing.end') {
          this.emit('Tracing.dataCollected', {value:[begin, task, end]});
          this.emit('Tracing.tracingComplete', {dataLossOccurred:mode === 'loss'});
        }
      },
      async detach() { calls.push('detach'); }
    });
    const run = () => traceRestoreCompiler({newBrowserCDPSession:async () => session}, async () => {
      calls.push('restore');
      if (mode === 'restore') throw Error('Restore aborted');
    });
    if (mode === 'normal') assert.equal((await run()).topTier.cpuMs, 5.1);
    else await assert.rejects(run, {unsupported:/category/, loss:/Lost/, restore:/aborted/}[mode]);
    assert.deepEqual(calls, ['Tracing.getCategories',
      ...(mode === 'unsupported' ? [] : ['Tracing.start', 'restore', 'Tracing.end']), 'detach']);
  }
});
