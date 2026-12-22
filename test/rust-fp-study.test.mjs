// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fpPass,fpDifference} from './rust-regions/fp-pass.js';
import {checkFpArm,validateFpProbe} from './rust-regions/fp-checks.mjs';
import {schedule} from './rust-regions/fallback-study.mjs';

test('FP probes count reached owners separately from executed helper calls',async () => {
  const memory = new ArrayBuffer(1024*1024);
  const core = {HEAPU8:new Uint8Array(memory),_malloc:() => 8};
  const owner = {entry:4,entries:[4],code:new Uint8Array(4096)};
  const outline = f => ({fragment:{...f,code:f.code.slice(64)},pairs:4,
    sites:Array.from({length:8},(_,i)=>100+i*8)});
  const sub = fpPass(core,outline,f=>f);
  const [body] = sub.rewrite([owner]);
  assert.equal(body.sites.length,9);
  const p = {blockInputs:{fragments:1,bytes:4096},modules:1,codeBytes:4700,outline:await sub.report()};
  const bins = new BigUint64Array(memory);
  bins[1] = 7n;
  const before = sub.sample();
  bins[1] = 20n;
  bins[2] = 3n;
  const counts = fpDifference(before,sub.sample(),sub.selected());
  const summary = validateFpProbe(p.outline,counts,13);
  assert.deepEqual(summary,{entered:1,called:1,calls:3,entries:13,sites:8,bytes:4096,changed:1,modules:1});
  assert.throws(() => validateFpProbe(p.outline,counts,14));
  assert.throws(() => fpDifference(sub.sample(),before,sub.selected()));
  const run = fpPass(core,outline,null);
  run.rewrite([owner]);
  const q = {...p,outline:await run.report(),codeBytes:4100};
  checkFpArm(p,null,'hits');
  checkFpArm(q,p,'timing');
  assert.throws(() => checkFpArm({...q,codeBytes:4650},p,'timing'));
  assert.throws(() => checkFpArm({...q,outline:{...q.outline,pairs:7}},p,'timing'));
  assert.throws(() => run.sample());
  assert.throws(() => sub.rewrite([owner]));
});

test('the broader trial uses a new reference for each order and rejects partial arms', () => {
  const trials = schedule('8-11','fp');
  assert.equal(trials.length,35);
  for (const scene of 'ABCDE') {
    const list = n => trials.filter(t=>t.scene === scene && t.pass === n).map(t=>t.id);
    assert.deepEqual(list(1),['Q',...list(2).reverse()]);
    assert.equal(list(2).sort().join(''),'AFN');
  }
  const paired = schedule('8-11','compose');
  assert.equal(paired.length,26);
  for (const scene of 'DA') {
    const list = n => paired.filter(t=>t.scene === scene && t.pass === n).map(t=>t.id);
    assert.deepEqual(list(1),['P','Q','R',...list(2).reverse()]);
    assert.equal(list(2).sort().join(''),'ADFNT');
  }
  assert.equal(schedule('8-11','audioE').map(t=>t.id).join(''),'PACDNNDCA');
});
