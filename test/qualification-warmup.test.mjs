// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {schedule} from './qualification/run.mjs';
import {routeWarmup,samePreparation,validateWarmup} from './qualification/romd/warmup.mjs';

const args = ['compatibility','baseline',30,'reference'];
const config = {level:'compatibility',variant:'baseline',version:'4.2.3-12',diagnostics:true,
  profile:'reference',identity:'a'.repeat(64),seconds:30,motion:false};
const at = 'http://localhost:4375';

test('balances the scratch worker only in a local baseline diagnostic',() => {
  const arms = schedule(...args,'--compare-warmup');
  assert.deepEqual(arms.map(a => a.warmup),['unavailable','normal','normal','unavailable']);
  assert.ok(arms.every(a => a.motion === false && a.variant === 'baseline'));
  const rows = arms.map(({warmup},position) => ({...config,position,warmup:{mode:warmup},suite:'one',
    browser:'test',regions:{modules:5,entries:10,bytes:200,codeBytes:155,declined:0,invalid:0,
      stale:0,total:6,compiled:5,refused:0,deferred:1,warmed:position === 1 ? 4 : 0}}));
  assert.ok(samePreparation(rows));
  assert.ok(!samePreparation(rows.slice(0,3)));
  assert.ok(!samePreparation(rows.with(3,{...rows[3],identity:'b'.repeat(64)})));
  assert.ok(!samePreparation(rows.with(2,{...rows[2],profile:'stress'})));
  ++rows[1].regions.deferred;
  assert.ok(!samePreparation(rows));
  assert.ok(schedule(...args.with(3,'stress'),'--compare-warmup').every(a => a.profile === 'stress'));
  for (const [i,v] of ['performance','release',20,'unknown'].entries())
    assert.throws(() => schedule(...args.with(i,v),'--compare-warmup'));
});

test('only the exact optional worker request changes and the completion count confirms the arm',async () => {
  for (const warmup of ['normal','unavailable']) {
    const calls = [];
    let url, callback;
    const context = {route:(u,c) => { url=u; callback=c; }};
    const run = {...config,warmup};
    for (const override of [{seed:true},{motion:true},{identity:'invalid'},{direct:{}},{variant:'release'}])
      await assert.rejects(routeWarmup(context,at,{...run,...override}),/warmup/);
    await assert.rejects(routeWarmup(context,'https://example.org',run),/warmup/);
    const proof = await routeWarmup(context,at,run);
    assert.equal(url,at+'/dolphin/lab/'+run.identity+'/data/cores/dolphin-webgpu/region-compiler.js');
    const r = {request:() => ({url:() => url,method:() => 'GET'}),
      continue:async () => calls.push('proceed'),abort:async code => calls.push(code)};
    assert.throws(proof,/warmup/);
    await callback(r);
    assert.deepEqual(calls,[warmup === 'normal' ? 'proceed' : 'failed']);
    const row = {...run,restored:true,motionEnabled:false,warmup:proof(),
      regions:{modules:13,warmed:warmup === 'normal' ? 9 : 0}};
    validateWarmup(row);
    for (const warmed of [undefined,-1,14,warmup === 'normal' ? 0 : 1])
      assert.throws(() => validateWarmup({...row,regions:{modules:13,warmed}}),/warmup/);
    await callback(r);
    assert.throws(proof,/warmup/);
  }
});
