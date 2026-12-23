// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseGuestSymbols} from '../guest-cpu.mjs';
import {transitionSamples} from './transition-samples.mjs';

const epoch = 1_700_000_000_000;
function fixture() {
  const anchors = {start:epoch,finish:epoch+20};
  const bounds = {from:epoch+2,to:epoch+12};
  const marks = ['finish','start'].map((side,i) =>
    ({name:'dolphin.transition.'+side,pid:22,tid:33,ts:120_000-i*20_000}));
  const symbols = parseGuestSymbols([
    '1:CachedInterpreter::Run()','2:CachedInterpreter::ExecuteOneBlock(bool)',
    '3:CoreTiming::CoreTimingManager::Advance()','4:Common::BlockingLoop::Wait()',
    '5:Private<Example>()','6:/local/build/file.cc','7:func_abcdef0123456789',
    '8:LongFunction'+'X'.repeat(70)
  ].join('\n'));
  const scriptId = 'core-script';
  function node(id,children,fn,script = scriptId) {
    const functionName = typeof fn === 'number' ? 'wasm-function['+fn+']' : fn;
    return {id,children,callFrame:{functionName,scriptId:script,url:'https://private.invalid/'}};
  }
  const nodes = [
    node(1,[2,3],1),node(2,[6,7,12,13,14,15],2),node(3,[4],3),node(4,[5],4),
    node(5,[],'sensitiveCallback','js-script'),node(6,[],4,'generated-script'),
    node(7,[],'r12345678_fdeadbeef','generated-script'),node(8,[],'(idle)','0'),
    node(9,[],'(program)','0'),node(10,[],'(garbage collector)','0'),node(11,[],'mark','0'),
    node(12,[],5),node(13,[],6),node(14,[],7),node(15,[],8),
    node(16,[1,8,9,10,11],'(root)','0')
  ];
  // Offsets 1, 2, 4, 3, 5, ... 15 ms. The first and last VI edges
  // land on samples. V8 can report adjacent samples out of order.
  const profile = {nodes,startTime:100_000,endTime:120_000,
    samples:[2,3,6,4,5,7,8,9,10,11,4,12,13,14,15],
    timeDeltas:[1,1,2,-1,2,...Array(10).fill(1)].map(n => n*1000)};
  const cpu = {profile,symbols,scriptId};
  return {cpu,marks,anchors,bounds,read:() => transitionSamples(cpu,marks,anchors,bounds)};
}

test('transition clips V8 wall samples, preserving scopes and separating generated code',() => {
  const {read} = fixture();
  assert.deepEqual(read(),{
    driftMs:0,durationMs:10,traceSamples:14,samples:9,maxSampleGapMs:2,
    groups:{generated:2,idle:1,unknown:0,program:1,timing:4,garbageCollector:1},
    coreLeaves:[
      {index:4,name:'Common::BlockingLoop::Wait',samples:2},
      {index:3,name:'CoreTiming::CoreTimingManager::Advance',samples:1}
    ],
    coreCallers:[
      {index:2,name:'CachedInterpreter::ExecuteOneBlock',samples:2},
      {index:3,name:'CoreTiming::CoreTimingManager::Advance',samples:2},
      {index:1,name:'CachedInterpreter::Run',samples:1},
      {index:4,name:'Common::BlockingLoop::Wait',samples:1}
    ]
  });
});

test('transition reports preserve gaps without guest execution or samples',() => {
  const {read,bounds} = fixture();
  Object.assign(bounds,{from:epoch+7,to:epoch+10});
  assert.deepEqual(read().groups,{generated:0,idle:1,unknown:0,program:1,garbageCollector:1});
  Object.assign(bounds,{from:epoch+9.5,to:epoch+11});
  const row = read();
  assert.equal(row.samples,0);
  assert.equal(row.maxSampleGapMs,1.5);
  assert.deepEqual(row.coreLeaves,[]);
  assert.deepEqual(row.coreCallers,[]);
});

test('transition output contains no page names, generated IDs, paths or complex symbols',() => {
  const {read,bounds} = fixture();
  bounds.to = epoch+20;
  const row = read();
  assert.deepEqual(row.coreLeaves.slice(2),[5,6,7,8].map(index => ({index,samples:1})));
  assert.doesNotMatch(JSON.stringify(row),
    /script|Callback|private|local|abcdef|deadbeef|LongFunction|wasm-function|https|1700000000000/i);
});

test('transition uses both anchors and rejects ambiguous marks, clock skew or invalid edges',() => {
  const {read,anchors} = fixture();
  anchors.finish += 1;
  assert.equal(read().driftMs,1);
  assert.equal(read().samples,9);
  for (const corrupt of [
    f => f.marks.pop(),f => f.marks.push({...f.marks[0]}),f => f.marks[0].tid++,
    f => f.marks[1].pid++,f => f.marks[0].ts = 99_999,f => f.marks[0].ts = NaN,
    f => f.anchors.finish += 1.25,f => f.anchors.start = Infinity,
    f => f.bounds.from = epoch-1,f => f.bounds.to = epoch+21,
    f => f.bounds.from = f.bounds.to,f => f.bounds.to = NaN
  ]) {
    const f = fixture();
    corrupt(f);
    assert.throws(f.read,/transition/);
  }
});

test('transition requires a matching active guest trace with adequate samples',() => {
  for (const corrupt of [
    c => c.scriptId = '',c => c.scriptId = 'another',c => c.profile.endTime--,
    c => c.profile.samples.fill(8),c => c.profile.timeDeltas.pop(),
    c => c.profile.samples.fill(11,1)
  ]) {
    const f = fixture();
    corrupt(f.cpu);
    assert.throws(f.read);
  }
});
