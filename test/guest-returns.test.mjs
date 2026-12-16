// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkReturns} from './guest-returns.mjs';

const sample = {
  calls:21, stops:2, notEntry:1, chained:100, chainMissing:5, chainBudget:1, chainRefused:2,
  returns:{continued:8, notEntry:1, stops:2, guestReturn:1, xer:5, msr:1, budget:2, staticExit:1, unknown:0,
    xerGuard:{soOnly:1, pendingOnly:3, both:1, invalid:0, external:1, decrementer:1, bothInterrupts:1,
      otherPending:1, pendingEE:3},
    rfi:{total:4, userMode:0, sameMsr:1, eeOnly:2, otherMsr:1, translationChange:1, pending:1,
      restoredEE:2, sameTarget:2, otherTarget:1, firstTarget:1, unaligned:0, mappedTarget:4},
    executedRfi:{total:8, userMode:1, pending:2, matched:4, msrMismatch:2, npcMismatch:2}}
};

test('outer returns conserve calls independently of successful chains and classify XER stops', () => {
  checkReturns(sample);
  for (const change of [{calls:22}, {stops:1}, {notEntry:0}, {chainMissing:6}, {returns:null}])
    assert.throws(() => checkReturns({...sample, ...change}), /returns/);
  for (const change of [{unknown:1, msr:0}, {pc:0}, {continued:7, budget:3}, {continued:9, budget:1},
    {staticExit:-1, msr:3},
    {xer:4, msr:2}, {budget:1.5, msr:1.5}, {xerGuard:[]}, {budget:Number.MAX_SAFE_INTEGER + 1}])
    assert.throws(() => checkReturns({...sample, returns:{...sample.returns,...change}}));
  for (const change of [{invalid:1}, {otherPending:0}, {pendingEE:5}, {both:2}, {pc:1}, {external:NaN}])
    assert.throws(() => checkReturns({...sample, returns:{...sample.returns,
      xerGuard:{...sample.returns.xerGuard,...change}}}), /XER/);
});

test('rfi projections are bounded by misses and interpreter outcomes may overlap', () => {
  const check = (name, change) => checkReturns({...sample, returns:{...sample.returns,
    [name]:{...sample.returns[name], ...change}}});
  for (const change of [{firstTarget:0, otherTarget:2}, {pc:1}, {otherTarget:2}, {translationChange:2},
    {sameMsr:2}, {pending:5}, {mappedTarget:5}, {total:6, sameMsr:3, sameTarget:4}])
    assert.throws(() => check('rfi', change), /projection/);
  check('rfi', Object.fromEntries(Object.keys(sample.returns.rfi).map(key => [key,0])));
  check('executedRfi', {matched:3});
  check('executedRfi', {matched:5});
  for (const change of [{matched:2}, {matched:6}, {pending:9}, {userMode:9}, {oldMsr:0}, {npcMismatch:-1}])
    assert.throws(() => check('executedRfi', change), /execution/);
});
