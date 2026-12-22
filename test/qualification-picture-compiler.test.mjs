// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {compilerEvents,validateCompiler} from './qualification/romd/picture-compiler.mjs';

const task = {pid:8,tid:10};
const span = {ms:2,endMs:4,stacks:{resetUs:100}};
const marker = (name,ts) => ({name:'dolphin.picture.'+name,ts,cat:'blink.user_timing',ph:'I',pid:8});
const begin = marker('begin',950), end = marker('end',5200);
const event = (name,ts,dur,tdur) => ({...task,cat:'v8.wasm',ph:'X',name:'wasm.'+name,
  ts,dur,tdur,args:{url:'private'}});
function measure(value) {
  const c = compilerEvents(task);
  c.collect({value});
  return c.measure(1000,1100,span);
}

test('isolates the emulator thread, clips uncertain edges and merges nested Wasm durations',() => {
  const top = event('TopTierCompilation',3150,1300,1200);
  const compiler = measure([end,top,begin,
    {...top,tid:9},{...top,pid:3},{...event('SyncCompile',3200,150,100),tid:9},
    event('SyncCompile',1300,250,90),event('SyncCompile',3010,350,200),
    event('CompileLazy',3400,20),event('SyncInstantiate',4900,200,155),
    {...event('SyncCompile',3480),ph:'I'},event('CompileLazy',5100,50,40)]);
  validateCompiler({...span,compiler});
  assert.deepEqual(compiler.preceding.coveredUs,[250,340]);
  assert.deepEqual(compiler.gap.coveredUs,[1450,1640]);
  assert.equal(compiler.preceding.tasks.compile.cpuUs,90);
  const {compile,instantiate,lazy,top:t,otherTop} = compiler.gap.tasks;
  assert.deepEqual(compile,{complete:0,edge:1,instant:1,wallUs:0,cpuUs:0,missing:0});
  assert.equal(instantiate.edge,1);
  assert.equal(lazy.cpuUs,null);
  assert.equal(lazy.missing,1);
  assert.equal(t.complete,1);
  assert.deepEqual(t,otherTop);
  assert.doesNotMatch(JSON.stringify(compiler),/private|url|tid|pid/);
});

test('detects overlapping lazy events even when another event spans both',() => {
  const {gap} = measure([begin,end,event('SyncCompile',3130,1500,1200),
    event('CompileLazy',3200,300,260),event('CompileLazy',3250,40,38),
    event('CompileLazy',3480,50,32)]);
  assert.equal(gap.lazyOverlapUs,60);
  assert.deepEqual(gap.coveredUs,[1500,1500]);
});

test('requires matching frame marks, valid durations and plausible union and clock counters',() => {
  for (const value of [[begin],[end],[begin,begin,end],[{...begin,pid:1},end],
    [begin,{...end,ts:5099}],[begin,end,event('SyncCompile',1280,-1)]])
    assert.throws(() => measure(value),/compiler trace/);
  for (const change of [s => s.coveredUs = [0,2101],s => s.coveredUs = [5,2],
    s => s.tasks.top.missing++,s => s.tasks.lazy.cpuUs = null,s => s.tasks.extra = {}]) {
    const compiler = measure([begin,end]);
    change(compiler.gap);
    assert.throws(() => validateCompiler({...span,compiler}),/compiler trace/);
  }
});
