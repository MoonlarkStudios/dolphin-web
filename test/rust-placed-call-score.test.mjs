// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {schedule,scorePlacedCalls} from './rust-regions/placed-call-score.mjs';

const close = (n,want) => assert.ok(Math.abs(n-want) < 1e-8);
const sequence = group => group.map(t => t.id).join('');

function fixture(repetitions = 1,design = 'placedCalls') {
  const trials = schedule('8-11',repetitions,design);
  const rows = trials.map(({scene,id,pass}) => {
    const common = {scene,id,pass,private:'private-input',digest:'a'.repeat(64)};
    if (!pass) {
      if (design === 'pairedCalls') {
        const caller = id !== 'H';
        return {...common,counts:{hot:caller ? 0 : 100,cold:1,interpreted:2,fallback:3,
          inlineHot:caller ? 90 : 0,inlineCold:caller ? 5 : 0,refused:caller ? 3 : 0}};
      }
      const hot = id === 'H' ? 100 : 90;
      const counts = scene === 'D' ? {hot,nested:hot-2,exhausted:1,flat:1} :
        {hot,second:80,continuation:hot,fallback:3,budget:1,mismatch:2,direct:hot};
      return {...common,counts:{...counts,private:'private-count'}};
    }
    const cpu = (pass%2 ? {B:500,L:400,D:450,R:300,N:100} : {B:800,L:600,D:500,R:400,N:160})[id];
    const timing = {...common,cpu,guestSeconds:24,wallMs:24000,speed:1,fresh:720,p99:16,slow:8};
    if (id === 'N') return timing;
    const extra = id === 'R' ? pass : 0;
    return {...timing,modules:3,entries:200,code:8192-extra,bytes:9500-extra,prep:500+extra,
      installMs:50+extra,runtimeCompiles:250+extra,runtimeCompileMs:15+extra,
      p99:16+extra,slow:10+extra,maxMs:42+extra,drops:extra,uncovered:45+extra,
      warmupAudioMs:15+extra,gameplayAudioMs:30-extra,rendererCpuSeconds:29+extra,
      rendererRssMiB:1024+extra,startupBackingMiB:450-extra,plan:{private:'private-plan'}};
  });
  return {rows,trials,score:() => scorePlacedCalls(rows,trials,design)};
}

test('diagnostic probes precede the complete forward and reversed two-scene sequence', () => {
  const trials = schedule('8-11');
  assert.equal(trials.length,24);
  assert.deepEqual(trials.slice(0,4).map(t => t.file),
    ['D-0-H.json','D-0-P.json','E-0-H.json','E-0-P.json']);
  assert.equal(sequence(trials.slice(4)),'BLNDRLDBRNNRBDLRDNLB');
  assert.deepEqual(trials.slice(4,14).map(t => t.scene+t.id),
    trials.slice(14).reverse().map(t => t.scene+t.id));
  for (const t of trials) {
    assert.equal(t.cadence,t.scene === 'D' ? 'stress' : 'half');
    assert.equal(t.target,t.id === 'N' ? 'desktop' : 'emulatorjs-worker');
    assert.equal(t.cpus,'8-11');
    assert.equal(t.arm,'continue');
    assert.equal(t.refill,'normal');
  }
});

for (const design of ['registerSave','registerRestore'])
test(design+' uses the single-scene factorial with two distinct refusal probes',() => {
  const {trials,rows} = fixture();
  const expected = schedule('8-11',1,design);
  assert.deepEqual(expected,trials.filter(t => t.scene === 'D'));
  const selected = rows.filter(r => r.scene === 'D');
  selected[0].counts = {hot:91,fallback:4};
  selected[1].counts = {hot:90,fallback:0};
  const {scenes} = scorePlacedCalls(selected,expected,design);
  assert.equal(scenes.length,1);
  assert.deepEqual(scenes[0].probes.H,{hot:91,fallback:4});
  assert.deepEqual(scenes[0].probes.P,{hot:90,fallback:0});
  assert.deepEqual(scenes[0].orders.map(o => o.order),['BLNDR','RDNLB']);
  assert.throws(() => scorePlacedCalls(selected,expected));
  assert.throws(() => scorePlacedCalls(selected.slice(1),expected.slice(1),design));
  for (const edit of [
    r => r[0].counts.hot = 0, r => r[1].counts.fallback = -1, r => delete r[1].counts.fallback,
    r => r[0].counts.extra = 0, r => r[2].counts = r[0].counts
  ]) {
    const changed = structuredClone(selected);
    edit(changed);
    assert.throws(() => scorePlacedCalls(changed,expected,design));
  }
});

test('paired calls separate six probes from mirrored full-rate A and B timings',() => {
  const {trials,score} = fixture(1,'pairedCalls');
  assert.equal(trials.length,26);
  assert.deepEqual(trials.slice(0,6).map(t => t.file),
    ['A-0-H.json','A-0-P.json','A-0-U.json','B-0-H.json','B-0-P.json','B-0-U.json']);
  assert.equal(sequence(trials.slice(6)),'BLNDRLDBRNNRBDLRDNLB');
  assert.ok(trials.every(t => t.cadence === 'full' &&
    t.target === (t.id === 'N' ? 'desktop' : 'emulatorjs-worker')));
  const {scenes:[a,b]} = score();
  assert.deepEqual([a.scene,b.scene],['A','B']);
  assert.deepEqual(a.orders.map(o => o.order),['BLNDR','RDNLB']);
  assert.deepEqual(b.orders.map(o => o.order),['LDBRN','NRBDL']);
  assert.deepEqual(a.probes.H,{hot:100,cold:1,interpreted:2,fallback:3,inlineHot:0,inlineCold:0,refused:0});
  assert.deepEqual(b.probes.P,{hot:0,cold:1,interpreted:2,fallback:3,inlineHot:90,inlineCold:5,refused:3});
  assert.deepEqual(b.probes.U,b.probes.P);
});

test('paired calls compare integration within each order and preserve costs and native ratios',() => {
  const f = fixture(2,'pairedCalls');
  for (const r of f.rows) {
    if (r.id === 'D') {
      r.maxMs += r.pass;
      r.gameplayAudioMs -= r.pass;
      if (r.scene === 'B' && r.pass > 2) r.cpu *= 2;
    }
  }
  const result = f.score();
  const {scenes:[a,b]} = result;
  assert.deepEqual(a.orders[0].delta,{RB:-200,RL:-100,RD:-150,LB:-100,DB:-50,DL:50});
  assert.deepEqual(a.orders[0].nativeMultiples,{B:5,L:4,D:4.5,R:3});
  assert.equal(a.orders[1].delta.DL,-100);
  close(a.orders[0].cpuChangePercent.DL,12.5);
  close(a.orders[1].cpuChangePercent.DL,-100/6);
  close(a.mean.cpuChangePercent.DL,(12.5-100/6)/2);
  assert.equal(a.mean.delta.DL,-25);
  assert.equal(b.mean.delta.DL,212.5);
  assert.equal(a.mean.changes.DL.maxMs,2.5);
  assert.equal(a.mean.changes.DL.gameplayAudioMs,-2.5);
  assert.deepEqual(Object.keys(a.mean.changes.DL),Object.keys(a.mean.changes.RD));
  assert.doesNotMatch(JSON.stringify(result),/interaction|Points|private|digest|8-11|\.json/);
});

test('paired call scoring requires the correct hot path, counter shape and separate timings',() => {
  for (const mutate of [
    r => r[0].counts.hot = 0,
    r => r[0].counts.inlineHot = 1,
    r => r[0].counts.inlineCold = 1,
    r => r[0].counts.refused = 1,
    r => r[1].counts.inlineHot = 0,
    r => r[2].counts.inlineHot = 0,
    r => delete r[3].counts.interpreted,
    r => r[4].counts.unexpected = 0,
    r => r[5].counts.refused = -1,
    r => r[6].counts = r[0].counts,
    r => [r[1],r[2]] = [r[2],r[1]],
    r => r.pop()
  ]) {
    const f = fixture(1,'pairedCalls');
    mutate(f.rows);
    assert.throws(f.score);
  }
});

test('five rotations balance each position and ordered neighbor pair within each scene', () => {
  const trials = schedule('8-11',5);
  assert.equal(trials.length,104);
  assert.equal(new Set(trials.map(t => t.file)).size,trials.length);
  for (const scene of ['D','E']) {
    const orders = Array.from({length:10},(_,i) =>
      sequence(trials.filter(t => t.scene === scene && t.pass === i+1)));
    for (let i = 0; i < orders.length; i += 2)
      assert.equal(orders[i+1],[...orders[i]].reverse().join(''));
    for (const x of 'BLDRN') {
      for (let i = 0; i < 5; ++i) assert.equal(orders.filter(s => s[i] === x).length,2);
      for (const y of 'BLDRN') if (x !== y)
        assert.equal(orders.filter(s => s.includes(x+y)).length,2);
    }
  }
  for (const n of [0,1.5,'2',6]) assert.throws(() => schedule('8-11',n));
  assert.throws(() => schedule('8-10'));
});

test('matched CPU, native multiples and interactions use the appropriate reference in each order', () => {
  const result = fixture().score();
  const {scenes:[d,e]} = result;
  assert.deepEqual(Object.keys(result),['repetitions','scenes']);
  assert.deepEqual([d.scene,e.scene],['D','E']);
  assert.deepEqual(d.probes.H,{hot:100,nested:98,exhausted:1,flat:1});
  assert.deepEqual(e.probes.P,{hot:90,second:80,continuation:90,fallback:3,budget:1,mismatch:2,direct:90});
  assert.deepEqual(d.orders.map(o => o.order),['BLNDR','RDNLB']);
  const [a,b] = d.orders;
  assert.deepEqual(a.delta,{RB:-200,RL:-100,RD:-150,LB:-100,DB:-50});
  for (const [key,v] of Object.entries({RB:-40,RL:-25,RD:-100/3,LB:-20,DB:-10}))
    close(a.cpuChangePercent[key],v);
  assert.deepEqual(a.nativeMultiples,{B:5,L:4,D:4.5,R:3});
  assert.equal(b.nativeMultiples.R,2.5);
  assert.equal(a.interaction.delta,-50);
  close(a.interaction.percent,-100/6);
  close(a.interaction.directPoints,-40/3);
  close(a.interaction.batchPoints,-15);
  assert.equal(b.interaction.delta,100);
  assert.equal(d.mean.interaction.delta,25);
  assert.equal(d.mean.cpu.N,130);
  assert.equal(d.mean.delta.RB,-300);
  close(d.mean.cpuChangePercent.RB,-45);
  assert.equal(d.mean.nativeMultiples.R,2.75);
  assert.deepEqual(JSON.parse(JSON.stringify(result)),result);
  assert.doesNotMatch(JSON.stringify(result),/private|digest|[a]{64}|8-11|\.json/);
});

test('means combine full rotations within a scene and preserve costs, tails and audio windows', () => {
  const f = fixture(2);
  for (const r of f.rows) {
    if (r.scene === 'E' && r.pass > 2 && r.id === 'R') r.cpu *= 2;
    if (r.scene === 'D' && r.pass === 3 && r.id === 'L') --r.fresh;
  }
  const {scenes:[d,e],repetitions} = f.score();
  assert.equal(repetitions,2);
  assert.deepEqual(e.orders.map(o => o.pass),[1,2,3,4]);
  assert.equal(d.sameFreshPictures,false);
  assert.equal(e.sameFreshPictures,true);
  close(d.mean.cpuChangePercent.RB,-45);
  close(e.mean.cpuChangePercent.RB,-17.5);
  close(e.mean.nativeMultiples.R,4.125);
  assert.equal(e.mean.cpu.R,525);
  assert.equal(d.orders[3].arms.R.rendererRssMiB,1028);
  const costs = d.mean.changes.RD;
  for (const key of ['prep','installMs','runtimeCompiles','runtimeCompileMs','p99','slow',
    'maxMs','drops','uncovered','warmupAudioMs','rendererCpuSeconds','rendererRssMiB'])
    assert.equal(costs[key],2.5);
  for (const key of ['code','bytes','gameplayAudioMs','startupBackingMiB']) assert.equal(costs[key],-2.5);
});

test('rejects missing probes, reordered, incomplete or duplicate trials, and invalid measurements', () => {
  for (const mutate of [
    f => f.rows.pop(),
    f => { f.rows.pop(); f.trials.pop(); },
    f => delete f.rows[0].counts.flat,
    f => f.rows[1].counts.hot = 0,
    f => f.rows[3].counts.direct = -1,
    f => f.rows.reverse(),
    f => f.trials[2].cpus = '2-5',
    f => f.trials[7].file = f.trials[8].file,
    f => { for (const list of [f.rows,f.trials]) list[4].id = 'P'; },
    f => { for (const list of [f.rows,f.trials]) [list[8],list[9]] = [list[9],list[8]]; },
    f => f.rows.find(r => r.id === 'N').cpu = Number.MIN_VALUE,
    f => f.rows[4].cpu = NaN,
    f => f.rows[5].rendererRssMiB = 0,
    f => f.rows.at(-1).gameplayAudioMs = undefined
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(f.score);
  }
});
