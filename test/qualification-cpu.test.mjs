// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {discovery,taskClock,withGuestCpu} from './qualification/romd/cpu.mjs';

const symbols = new Map([[10,'CachedInterpreter::Run()'],[41,'CachedInterpreter::ExecuteOneBlock(bool)']]);
const mark = {name:'pilot',cat:'blink.user_timing',ph:'I',pid:3,tid:4};
const header = {name:'Profile',cat:'disabled-by-default-v8.cpu_profiler',id:'0x1',pid:3,tid:5};
const node = (id, index, scriptId = '2', parent) => ({
  id,parent,callFrame:{scriptId,functionName:'wasm-function['+index+']'}
});
const run = node(1,10), execute = node(7,41,'2',1);
const chunk = (...nodes) => ({...header,name:'ProfileChunk',tid:11,args:{data:{cpuProfile:{nodes}}}});

function resolve(...events) {
  const profile = discovery(symbols,mark.name);
  events.forEach(profile.add);
  return profile.match();
}

test('selects the anchored renderer and Profile thread across out-of-order chunks', () => {
  const unrelated = [header,chunk(run,execute)].map(event => ({...event,pid:9}));
  assert.deepEqual(resolve(...unrelated,chunk(execute),header,mark,chunk(run)),{pid:3,tid:5});
  const local = [header,chunk(run,execute)].map(({id,...e}) => ({...e,id2:{local:id}}));
  assert.deepEqual(resolve(mark,...local),{pid:3,tid:5});
});

test('rejects incomplete, ambiguous and main-thread loop profiles', () => {
  const pair = chunk(run,execute);
  const other = [header,pair].map(event => ({...event,id:'0x2',tid:9}));
  for (const events of [
    [header,pair], [mark,mark,header,pair], [mark,pair], [mark,header,header,pair],
    [mark,header,pair,...other], [mark,{...header,tid:4},pair], [mark,header,{...pair,pid:9}],
    [mark,header,chunk(run)], [mark,header,chunk(run,node(7,41,'3',1))],
    [mark,header,chunk(run,node(7,41,'2',4))], [mark,header,chunk(run),{...chunk(execute),id:'0x2'}],
    [mark,header,pair,chunk(node(9,10,'3'),node(10,41,'3',9))]
  ]) assert.throws(() => resolve(...events), /Unverified/);
});

test('reads cumulative task CPU in ms, never wait or elapsed time', () => {
  const values = ['1500000 1 5\n','1500000 9000000 10','3500000 9100000 11'];
  const clock = taskClock(() => values.shift());
  assert.deepEqual([clock(),clock(),clock()],[1.5,1.5,3.5]);
  assert.equal(clock.reason,undefined);
});

test('fails permanently on task loss, bad counter or regression', () => {
  for (const bad of ['0 5 2','9 5 2','bad output','9007199254740992 1 1','10 2 3 4',null]) {
    const values = ['10 4 1',bad,'11 5 3'];
    const read = taskClock(() => {
      const value = values.shift();
      if (value === null) throw Error('gone');
      return value;
    });
    assert.ok(read() > 0);
    assert.equal(read(),null);
    assert.equal(read.reason,'task-lost');
    assert.equal(read(),null);
    assert.equal(values.length,1);
  }
});

test('an unavailable probe still runs gameplay once and preserves errors', async () => {
  const measure = run => withGuestCpu(null,null,null,'release',run);
  let runs = 0;
  assert.equal(await measure(read => {
    runs++;
    assert.equal(read(),null);
    assert.equal(read.reason,'unsupported');
    return 3;
  }),3);
  assert.equal(runs,1);
  await assert.rejects(measure(async () => { throw Error('gameplay'); }), /gameplay/);
});
