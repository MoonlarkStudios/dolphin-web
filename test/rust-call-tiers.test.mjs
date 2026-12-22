// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callTierLog} from './rust-regions/call-tier-log.mjs';

const block = {};
const calls = [true,false].map(tail => ({block,tail,target:6}));
const body = {target:{index:5, bodyBytes:6017}, leaf:{index:6, bodyBytes:332}, calls, normalFirst:false};
const log = s => '[pid=25][out] ' + s;
const event = s => log('[function 5: ' + s + ']');
const eligible = event('call #1 inlineable (monomorphic)');
const hot = 'in function 5, considering call #1, case #0, to function 6 ' +
  '(relative_call_count=0.999837, size=332, score=0.003012)... budget=min(12034, 6618), size 6017->6349 ';
const record = [
  log('Compiled function 0xaa#5 using Liftoff, took 2 μs; bodysize 6017 codesize 15476'),
  log('Compiled function 0xaa#6 using Liftoff, took 1 μs; bodysize 332 codesize 1156'),
  eligible,
  event('expanding topmost caller... budget=min(12034, 6618), size 6017->6017 queueing 2 callee(s)'),
  event(hot + 'decided to inline! queueing 2 callee(s)'),
  event('in function 6, considering call #0, case #0, to function 0 (relative_call_count=0.000000, size=0, score=0.000000)... imported function'),
  event('in function 5, considering call #0, case #0, to function 6 (relative_call_count=0.000000, size=332, score=0.000000)... not called often enough'),
  event('inlining direct call #1 to function 6'),
  event('emitted 2869 nodes'),
  eligible,
  log('Compiled function 0xaa#5 using TurboFan, took 38 μs; bodysize 6017 codesize 7032 name wasm-function#5')
];

test('ordinary tiering attributes positive decisions separately from eligibility and nested copies', () => {
  assert.deepEqual(callTierLog(record,body,false), {
    liftoff:15476,turboFan:7032,nodes:2869,budget:6618,feedback:0.999837,
    capInline:false,normalInline:true,capReason:'frequency',normalReason:'inline'
  });
  const reversed = {...body,calls:[...calls].reverse(),normalFirst:true};
  const tail = record.with(7,event('inlining direct tail call #1 to function 6'));
  const sample = callTierLog(tail,reversed,true);
  assert.equal(sample.capInline,true);
  assert.equal(sample.normalInline,false);
  assert.equal(sample.capReason,'inline');
  assert.throws(() => callTierLog(tail,reversed,false));
});

const split = {...body,ordinary:{index:8,bodyBytes:361,name:'private_return'},
  calls:[calls[0],{...calls[1],target:8}]};
const ordinary = record
  .with(1,log('Compiled function 0xaa#8 using Liftoff, took 1 μs; bodysize 361 codesize 1216 name private_return'))
  .with(4,record[4].replace('function 6','function 8').replace('size=332','size=361').replace('6349','6378'))
  .with(5,record[5].replace('in function 6','in function 8'))
  .with(7,event('inlining direct call #1 to function 8'));

test('a private ordinary call and the public cap use their own function indices and sizes', () => {
  assert.deepEqual(callTierLog(ordinary,split,false),callTierLog(record,body,false));
  const reversed = {...split,calls:[...split.calls].reverse(),normalFirst:true};
  const reordered = ordinary.map((s,i) => i === 6 ? s.replace('call #0','call #1') : s.replace('call #1','call #0'));
  assert.deepEqual(callTierLog(reordered,reversed,false),callTierLog(ordinary,split,false));
  const capped = record
    .with(2,eligible.replace('#1','#0'))
    .with(4,record[4].replace('call #1','call #0'))
    .with(6,record[6].replace('call #0','call #1').replace('function 6','function 8').replace('332','361'))
    .with(7,event('inlining direct tail call #0 to function 6'))
    .with(9,eligible.replace('#1','#0'));
  const result = callTierLog(capped,split,true);
  assert.equal(result.capInline,true);
  assert.equal(result.capReason,'inline');
  assert.equal(result.normalInline,false);
  assert.equal(result.normalReason,'frequency');
  assert.throws(() => callTierLog(capped,split,false));
  assert.throws(() => callTierLog(capped.with(6,capped[6].replace('361','332')),split,true));
  assert.throws(() => callTierLog([...capped,ordinary[1]],split,true));
});

test('unused siblings cannot supply a compilation, feedback or inline decision', () => {
  for (const [i,from,to] of [
    [1,'private_return','public_return'],[4,'size=361','size=332'],[4,'6378','6349'],
    [4,'0.999837','0.000000'],[5,'in function 8','in function 6'],[6,'332','361'],
    [6,'0.000000','0.100000'],[6,'function 6','function 8'],[7,'function 8','function 6']
  ]) {
    assert.ok(ordinary[i].includes(from));
    assert.throws(() => callTierLog(ordinary.with(i,ordinary[i].replace(from,to)),split,false));
  }
  assert.throws(() => callTierLog([...ordinary,record[1]],split,false));
  assert.throws(() => callTierLog([...ordinary,log('[function 6: emitted 10 nodes]')],split,false));
  const copy = {...split,ordinary:{...split.ordinary,bodyBytes:332}};
  const copied = ordinary.map(s => s.replace('361','332').replace('6378','6349'));
  assert.equal(callTierLog(copied,copy,false).normalInline,true);
  assert.throws(() => callTierLog(copied.with(1,record[1]),copy,false));
});

test('a hot but rejected call does not count as an inline', () => {
  const rejected = record.with(4,event(hot+'not enough inlining budget')).with(7,eligible);
  assert.throws(() => callTierLog(rejected,body,false)); // Actually fits.
  const compact = {...body,target:{index:5,bodyBytes:518}};
  const lines = rejected.map(s => s.replaceAll('6017','518').replace('6349','850')
    .replace('12034, 6618','1036, 600'));
  const result = callTierLog(lines,compact,false);
  assert.equal(result.normalInline,false);
  assert.equal(result.normalReason,'budget');
  assert.throws(() => callTierLog(lines.with(7,record[7]),compact,false));
  assert.throws(() => callTierLog(record.with(7,eligible),body,false));
});

test('ambiguous tiers, targets, feedback and missing decisions fail closed', () => {
  for (const [i,from,to] of [
    [0,'0xaa','0xab'],[1,'#6','#7'],[1,'332','330'],[2,'#1','#7'],[3,'6017','6016'],
    [4,'0.999837','0.000000'],[4,'size=332','size=333'],[4,'function 6','function 4'],
    [4,'6349','6350'],[4,'6618','6617'],[4,'6017','6016'],
    [6,'0.000000','0.000001'],[7,'direct','direct tail'],[7,'function 6','function 3'],
    [10,'pid=25','pid=26'],[10,'wasm-function#5','unknown'],[10,'codesize 7032','codesize 0']
  ]) {
    assert.ok(record[i].includes(from));
    assert.throws(() => callTierLog(record.with(i,record[i].replace(from,to)),body,false));
  }
  for (const i of [0,1,3,4,6,7,8,10]) {
    assert.throws(() => callTierLog(record.with(i,''),body,false));
    assert.throws(() => callTierLog(record.toSpliced(i,0,record[i]),body,false));
  }
  assert.throws(() => callTierLog(['[err] unrecognized flag',...record],body,false));
});
