// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {schedule, confirmStudy} from './rust-regions/fallback-study.mjs';
import {scoreFallback} from './rust-regions/fallback-score.mjs';
import {exitCounts} from './rust-regions/fallback-metrics.mjs';
import {checkLowering} from './rust-regions/gameplay.mjs';

test('the interleaved schedule balances every host within each scene', () => {
  const all = schedule('8-11');
  assert.equal(all.length,65);
  assert.equal(new Set(all.map(r => r.file)).size,65);
  for (const scene of 'ABCDE') {
    const list = pass => all.filter(t => t.scene === scene && t.pass === pass).map(t => t.id);
    assert.equal(list(1)[0],'P');
    assert.deepEqual(list(1).slice(1),list(2).reverse());
    assert.equal(list(2).sort().join(''),'ABCDHN');
  }
  assert.throws(() => schedule('8-11','invalid'));
  assert.throws(() => scoreFallback(schedule('8-11','pilot')));
});

test('the score uses within-order ratios and additive differences against one common control', () => {
  const rows = schedule('8-11').map(t => new Proxy({...t,
    cpu:({A:100,B:104,C:90,D:81,H:89,N:t.pass === 1 ? 10 : 20})[t.id]}, {
    get:(row,key) => row[key] ?? 1
  }));
  const s = scoreFallback(rows);
  assert.equal(s.ratios.A,7.5);
  assert.equal(s.meanPointsOfA.DC,-9);
  assert.equal(s.meanPointsOfA.CA+s.meanPointsOfA.DC,s.meanPointsOfA.DA);
  assert.ok(Math.abs(s.relative.DC.median+10)<1e-9);
  assert.equal(s.relative.BA.lower,0);
  assert.equal(s.relative.DC.lower,10);
  assert.throws(() => scoreFallback(rows.with(1,rows[2])));
  assert.throws(() => scoreFallback(rows.slice(1)));
});

test('the bridge must retain every public byte and add a single 10-byte tail per owner', () => {
  const stats = {mode:'timing',pass:'pairedBridge',changed:2,refused:2,fragments:4,
    inputBytes:4000,outputBytes:4020,publicBytes:2000,replacedBytes:2000,privateBytes:20,
    large:1,blocks:2,digest:'e'.repeat(64)};
  checkLowering('rust',stats,'pairedBridge');
  for (const bad of [{outputBytes:4030},{publicBytes:1999},{privateBytes:22},{changed:1}])
    assert.throws(() => checkLowering('rust',{...stats,...bad},'pairedBridge'));
});

test('a plan, selected owner, emitted payload or observation mismatch invalidates timing', () => {
  const plan = {study:{owners:'1'.repeat(64), payload:'2'.repeat(64), count:2,
    workers:4, compile:10, warm:5}, rust:{large:1,changed:2}, modules:8, warmed:4,
    planDigest:'3'.repeat(64)};
  const row = {memory:{renderers:2,rssMiB:150}};
  confirmStudy(plan,row,'C',plan);
  for (const patch of [{payload:'4'.repeat(64)}, {workers:5}, {compile:-1}, {owners:'5'.repeat(64)},
    {owners:undefined},{count:1}])
    assert.throws(() => confirmStudy({...plan,study:{...plan.study,...patch}},row,'C',plan));
  assert.throws(() => confirmStudy(plan,{},'C',plan));
  assert.throws(() => confirmStudy({...plan,modules:7},row,'C',plan));
});

test('normal completed dispatches are separated from other private handoffs', () => {
  const before = Array(12).fill(4), after = [...before.slice(0,8),5,8,12,12];
  assert.deepEqual(exitCounts(before,after),
    {small:{completed:1,handoffs:4},large:{completed:8,handoffs:8}});
  for (const bad of [after.slice(0,11),after.with(8,10),after.with(11,3),after.with(9,NaN)])
    assert.throws(() => exitCounts(before,bad));
});
