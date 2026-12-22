// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {dispatchInput} from './qualification/dispatch-input.mjs';
import {schedule} from './qualification/run.mjs';

test('dispatch changes only guarded exits in the same cumulative player',() => {
  const plan = schedule('performance','dispatch',20);
  assert.deepEqual(plan.map(arm => arm.exit),['control','timing','timing','control']);
  assert.ok(plan.every(arm => arm.apply && arm.variant === 'rust' && arm.profile === 'reference'));
  const measured = schedule('compatibility','dispatch',20,'budget','--no-motion');
  assert.deepEqual(measured,plan.map(arm => ({...arm,motion:false,profile:'budget'})));
  for (const args of [
    ['smoke','dispatch',20],['performance','dispatch',19],
    ['compatibility','dispatch',20],['compatibility','dispatch',20,'stress','--compare-motion']
  ]) assert.throws(() => schedule(...args));
});

test('dispatch requires both private studies and an explicit scene',async () => {
  for (const args of [['','reference','A'],['ledger','','B'],['ledger','reference','../A']])
    await assert.rejects(dispatchInput(...args),/Missing private dispatch comparison/);
});
