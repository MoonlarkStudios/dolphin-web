// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {callEvidence, leafHits, schedule, scoreCalls} from './rust-regions/call-study.mjs';
import {checkLowering} from './rust-regions/gameplay.mjs';

const recipe = '7'.repeat(64);
const cpus = '8-11';
const knobs = {leaf:['ABNL','BLAN'],parent:['ABTNLM','TABMLN']};
const probes = {leaf:'Q',parent:'PQ'};
const expected = {A:110,B:100,N:25,T:105,M:95,L:90};
for (const family of Object.keys(knobs)) {
  test(family + ' orders isolate grouping and compare fresh same-order native costs', () => {
    for (const [i,order] of knobs[family].entries()) {
      const scene = family === 'parent' ? 'E' : 'D';
      const plan = family + (i ? 'Repeat' : '');
      const trials = schedule(cpus,plan,scene);
      assert.equal(trials.map(t => t.id).join(''),probes[family] + order + [...order].reverse().join(''));
      assert.equal(new Set(trials.map(t => t.file)).size,trials.length);
      const rows = trials.map(({id,pass,branchPass}) => {
        assert.equal(id === 'N' ? branchPass : branchPass.slice(0,family.length),
          id === 'N' ? undefined : family);
        return probes[family].includes(id) ? {id,pass,counts:{hot:7}} :
          {id,pass,cpu:expected[id]*pass,fresh:1440};
      });
      const result = scoreCalls(rows,plan,scene);
      assert.equal(result.meanRatio.L,3.6);
      assert.equal(result.orders[0].delta.BA,-10);
      assert.equal(result.orders[1].delta.LA,-40);
      assert.equal(result.orders[0].delta[family === 'leaf' ? 'LB' : 'LT'],family === 'leaf' ? -10 : -15);
      if (family === 'parent') assert.equal(result.orders[0].delta.LM,-5);
      assert.throws(() => scoreCalls(rows.slice(1),plan,scene));
      assert.throws(() => scoreCalls(rows.toReversed(),plan,scene));
    }
  });
}

function arm(id,family) {
  const parent = family === 'parent', grouped = id !== 'A';
  const triple = parent && ['Q','L','T'].includes(id);
  const edges = parent ? 1 : 2;
  const probe = probes[family].includes(id);
  const pair = parent && ['M','P'].includes(id);
  const pass = pair ? 'parentLive' : family+'Inline';
  const added = pair ? 120 : parent ? 800 : 132;
  const index = triple ? 2 : Number(grouped);
  const modules = 3 + Number(parent && grouped);
  const call = {recipe,inventory:'b'.repeat(64),grouped,edges,
    local:(parent ? triple : grouped) ? edges : 0,...(parent && {triple})};
  const codeBytes = 4096 + 2*index + (probe ? 256 : 0) + ('ABT'.includes(id) ? 0 : added);
  const prepared = {call,entries:18,modules,codeBytes,bytes:codeBytes+100,
    planDigest:String(index).repeat(64),
    blockInputs:{groups:modules,fragments:5,captured:5,bytes:3500,digest:String(index+3).repeat(64)}};
  if (!'ABT'.includes(id)) prepared.rust = {pass,mode:probe ? 'hits' : 'timing',changed:1,
    refused:4,fragments:5,blocks:pair ? 4 : edges,digest:'a'.repeat(64),inputBytes:3500,
    outputBytes:3500+added,...(pair && {publicBytes:added,privateBytes:256,replacedBytes:256})};
  const counts = parent ? {rustCall:{hot:10,second:3,continuation:10,fallback:1},rustHits:11} :
    {rustLeaf:{hot:10,nested:5,exhausted:1,flat:4},rustHits:10};
  return [id,prepared,probe ? counts : {}];
}

for (const family of Object.keys(knobs)) {
  test(family + ' accepts only intact inventories, probes and installed growth in either order', () => {
    const parent = family === 'parent';
    const check = () => callEvidence(recipe,
      {edges:parent ? 1 : 2,owners:parent ? 3 : 2,originalLocal:0},family);
    for (const order of knobs[family]) {
      const verify = check();
      for (const id of probes[family] + order + [...order].reverse().join('')) {
        if (id === 'N') continue;
        const sample = arm(id,family);
        const r = sample[1].rust;
        if (r) checkLowering(r.mode === 'hits' ? 'hits' : 'rust',r,r.pass);
        verify(...sample);
      }
    }
    const control = parent ? 'T' : 'B';
    for (const change of [
      p => p.call.local = 0, p => p.call.edges++, p => p.call.inventory = '4'.repeat(64),
      p => p.blockInputs.bytes++, p => p.rust.digest = '6'.repeat(64),
      p => { p.codeBytes--; p.bytes--; }, p => p.bytes++,
      (_,r) => r.rustHits = 1
    ]) {
      const damaged = arm('L',family);
      change(damaged[1],damaged[2]);
      for (const reverse of [true,false]) {
        const verify = check();
        verify(...arm('Q',family));
        const rows = [arm(control,family),damaged];
        if (reverse) rows.reverse();
        assert.throws(() => rows.forEach(r => verify(...r)), String(change) + ' ' + reverse);
      }
    }
  });
}

test('the leaf observes all three outcomes, allowing one call across a sample boundary', () => {
  for (const n of [3,4,5]) {
    const counts = arm('Q','leaf')[2];
    counts.rustLeaf.flat = n;
    assert.equal(leafHits(counts).hot,10);
  }
  for (const n of [-1,0,2,6,1.25,NaN]) {
    const counts = arm('Q','leaf')[2];
    counts.rustLeaf.flat = n;
    assert.throws(() => leafHits(counts));
  }
});

test('the frame study keeps one placement and checks the three omitted stores in either order', () => {
  const candidate = id => {
    const [key,p,row] = arm(({U:'Q',R:'L'})[id] ?? id,'parent');
    if (id !== key) {
      p.codeBytes -= 22;
      p.bytes -= 22;
      p.rust.pass = 'parentFrame';
      p.rust.outputBytes -= 22;
      p.rust.digest = 'c'.repeat(64);
    }
    return [id,p,row];
  };
  const check = () => callEvidence(recipe,{owners:3,edges:1,originalLocal:0},'frame');
  for (const [plan,order] of [['frame','TLNR'],['frameRepeat','LRTN']]) {
    const trials = schedule(cpus,plan,'E');
    assert.equal(trials.map(t => t.id).join(''),'QU'+order+[...order].reverse().join(''));
    const verify = check();
    const rows = trials.map(({id,pass,branchPass}) => {
      if (id === 'N') return {id,pass,cpu:25};
      const sample = candidate(id);
      const r = sample[1].rust;
      if (r) checkLowering(r.mode === 'hits' ? 'hits' : 'rust',r,branchPass);
      const counts = verify(...sample);
      return {id,pass,...(counts ? {counts} : {cpu:id === 'R' ? 80 : expected[id]})};
    });
    const scores = scoreCalls(rows,plan,'E');
    assert.equal(scores.meanRatio.R,3.2);
    assert.equal(scores.meanDelta.RL,-10);
    assert.equal(scores.orders[1].delta.RT,-25);
  }
  for (const order of ['QUTLR','QURLT']) {
    for (const edit of [p => p.codeBytes++,p => p.bytes++,p => p.rust.outputBytes++,
      p => p.rust.digest = 'a'.repeat(64),p => p.rust.pass = 'parentInline']) {
      const verify = check();
      assert.throws(() => {
        for (const id of order) {
          const sample = candidate(id);
          if ('UR'.includes(id)) edit(sample[1]);
          verify(...sample);
        }
      });
    }
  }
});
