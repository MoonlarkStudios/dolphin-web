// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {independentOrders} from './rust-regions/gather-study.mjs';
import {repeatedFactorial,scoreFactorial} from './rust-regions/placement-factorial.mjs';

const sequences = ['ABNCD','BCADN','CDBNA','DNCAB','NADBC'];
const close = (actual,expected) => assert.ok(Math.abs(actual-expected) < 1e-8);

function fixture(scenes = 'A') {
  const trials = [...scenes].flatMap((scene,i) => {
    const first = [...sequences[i%sequences.length]];
    return [first,first.toReversed()].flatMap((order,n) =>
      order.map(id => ({scene,id,pass:n+1,file:'private-trial'})));
  });
  const rows = trials.map(({scene,id,pass}) => {
    const cpu = (pass === 1 ? {A:500,B:400,C:450,D:300,N:100} : {A:800,B:600,C:500,D:400,N:160})[id];
    const common = {scene,id,pass,cpu,guestSeconds:24,wallMs:24000,speed:1,fresh:720,p99:16,
      slow:8,digest:'f'.repeat(64),private:'private-row'};
    if (id === 'N') return common;
    const extra = id === 'D' ? pass : 0;
    return {...common,modules:10,entries:200,code:8192-extra,bytes:9500-extra,
      prep:200+extra,installMs:50+extra,runtimeCompiles:250+extra,runtimeCompileMs:12+extra,
      p99:16+extra,slow:8-extra,maxMs:30+2*extra,drops:extra,
      uncovered:40+extra,warmupAudioMs:18+extra,gameplayAudioMs:22-extra,
      rendererCpuSeconds:28-extra,rendererRssMiB:1200+10*extra,startupBackingMiB:400-extra,
      plan:{digest:'private-plan'}};
  });
  return {rows,trials,score:() => scoreFactorial(rows,trials)};
}

test('repeat preserves paired denominators, aligns rotated scenes and limits the public result',() => {
  const first = fixture('AEBCD'), second = fixture('DBCEA');
  const target = second.rows.find(r => r.id === 'D' && r.pass === 2 && r.scene === 'D');
  target.cpu = 960;
  const result = repeatedFactorial(first.score(),second.score());
  const d = result.scenes.find(s => s.scene === 'D');
  assert.equal(result.aggregate.orders,20);
  assert.equal(result.aggregate.lower.DA,19);
  assert.equal(d.lower.DA,3);
  close(d.cpuChangePercent.DA,(-40-50-40+20)/4);
  close(d.nativeMultiples.D,(3+2.5+3+6)/4);
  close(d.cpuSpreadPercent.D,100*(960-300)/490);
  close(result.aggregate.median.nativeMultiples.D,2.75);
  close(result.aggregate.median.cpuChangePercent.DA,-45);
  assert.doesNotMatch(JSON.stringify(result),/private|digest|[f]{64}/);
  for (const order of ['AEBCD','AEBDC','DBCE']) {
    assert.throws(() => repeatedFactorial(first.score(),fixture(order).score()));
  }
});

test('repeated campaigns reject mixed builds, changed recipes and copied evidence',() => {
  const identity = {design:'publicPair',build:'one',recipes:{A:'a',B:'b'},cpus:'8-11'};
  const native = (cpu,adapter='dev') => ({target:'desktop',data:{adapter,cpu}});
  const first = {identity:{...identity,selection:'AB',training:'abc'},prior:[{x:1,y:2},native(1)]};
  const second = {identity:{...identity,selection:'BA',training:'def'},prior:[{x:2,y:1},native(2)]};
  independentOrders(first,second);
  for (const change of [{build:'other'},{cpus:'4-7'},{recipes:{A:'a',B:'other'}}])
    assert.throws(() => independentOrders(first,{...second,identity:{...second.identity,...change}}));
  assert.throws(() => independentOrders(first,{...second,prior:[native(2,'other')]}),/native adapter/);
  assert.throws(() => independentOrders(first,{...second,prior:[{y:2,x:1},native(2)]}),/reused repeat/);
  assert.throws(() => independentOrders(first,{...second,prior:[native(1)]}),/reused repeat/);
});

test('all five contrasts and interactions use the matching order and its native denominator', () => {
  const {scenes:[{orders:[first,second],mean}],aggregate} = fixture().score();
  assert.equal(first.order,'ABNCD');
  assert.equal(second.order,'DCNBA');
  assert.deepEqual(first.delta,{DA:-200,DB:-100,DC:-150,BA:-100,CA:-50});
  for (const [key,n] of Object.entries({DA:-40,DB:-25,DC:-100/3,BA:-20,CA:-10}))
    close(first.cpuChangePercent[key],n);
  assert.deepEqual(first.nativeMultiples,{A:5,B:4,C:4.5,D:3});
  assert.equal(second.nativeMultiples.D,2.5);
  assert.equal(first.interaction.delta,-50);
  close(first.interaction.percent,-100/6);
  close(first.interaction.groupingPoints,-40/3);
  close(first.interaction.batchPoints,-15);
  assert.equal(second.interaction.delta,100);
  assert.equal(mean.interaction.delta,25);
  assert.equal(mean.cpu.N,130);
  assert.equal(mean.delta.DA,-300);
  close(mean.cpuChangePercent.DA,-45);
  assert.equal(mean.nativeMultiples.D,2.75);
  assert.deepEqual(aggregate.median,mean);
  assert.equal(aggregate.sameFreshPictures,true);
});

test('median across scenes follows order means, not a pooled median or ratio of totals', () => {
  const f = fixture('EDA');
  const ratios = {E:[0.4,1.8],D:[0.6,0.6],A:[0.7,1.1]};
  for (const r of f.rows) {
    if (r.id === 'A') r.cpu = 500;
    if (r.id === 'D') r.cpu = 500*ratios[r.scene][r.pass-1];
    if (r.id === 'N') r.cpu = 100;
  }
  const {aggregate,scenes} = f.score();
  assert.deepEqual(scenes.map(s => s.scene),['E','D','A']);
  assert.equal(aggregate.sceneCount,3);
  close(aggregate.median.cpuChangePercent.DA,-10);
  close(aggregate.median.nativeMultiples.D,4.5);
  close(aggregate.median.delta.DA,-50);
});

test('keeps all five orders, costs, tails and separate audio windows without private fields', () => {
  const f = fixture('AEBCD');
  f.rows.find(r => r.scene === 'B' && r.id === 'C').fresh--;
  const result = f.score();
  assert.deepEqual(result.scenes.map(s => s.orders[0].order),sequences);
  assert.equal(result.aggregate.sameFreshPictures,false);
  assert.equal(result.scenes[2].sameFreshPictures,false);
  const d = result.aggregate.median.changes.DA;
  assert.equal(d.prep,1.5);
  assert.equal(d.code,-1.5);
  assert.equal(d.p99,1.5);
  assert.equal(d.maxMs,3);
  assert.equal(d.slow,-1.5);
  assert.equal(d.drops,1.5);
  assert.equal(d.uncovered,1.5);
  assert.equal(d.warmupAudioMs,1.5);
  assert.equal(d.gameplayAudioMs,-1.5);
  assert.equal(d.rendererCpuSeconds,-1.5);
  assert.equal(d.rendererRssMiB,15);
  assert.equal(d.startupBackingMiB,-1.5);
  assert.equal(result.scenes[1].orders[1].arms.D.rendererRssMiB,1220);
  const json = JSON.stringify(result);
  assert.doesNotMatch(json,/private|digest|[f]{64}/);
  assert.deepEqual(JSON.parse(json),result);
});

test('rejects incomplete, mismatched, repeated and non-mirrored schedules', () => {
  for (const mutate of [
    ({rows}) => rows.pop(),
    ({rows}) => rows.reverse(),
    ({rows,trials}) => { rows.pop(); trials.pop(); },
    ({rows,trials}) => { rows[0].id = trials[0].id = 'N'; },
    ({rows,trials}) => { rows[0].scene = trials[0].scene = 'F'; },
    ({rows,trials}) => { rows[0].pass = trials[0].pass = 2; },
    ({rows,trials}) => {
      for (const list of [rows,trials]) [list[6],list[7]] = [list[7],list[6]];
    }
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(f.score);
  }
  assert.throws(() => scoreFactorial([],[]));
  assert.throws(fixture('AA').score);
});

test('rejects invalid times, missing costs and non-finite derived metrics', () => {
  for (const [id,key,value] of [
    ['N','cpu',0],['N','cpu',Number.MIN_VALUE],['B','cpu',Infinity],['C','speed',NaN],
    ['C','p99',99],['A','rendererRssMiB',undefined],['D','uncovered',-1],
    ['A','rendererRssMiB',0],['B','drops',0.5],['N','fresh',1.5],
    ['C','gameplayAudioMs',null],['A','rendererCpuSeconds','private']
  ]) {
    const f = fixture();
    f.rows.find(r => r.id === id)[key] = value;
    assert.throws(f.score);
  }
});
