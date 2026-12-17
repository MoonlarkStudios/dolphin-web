// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {checkRefill, observeRefill, refillSummary} from './refill.mjs';
import {hostTrials, refillTrials} from './compare-hosts.mjs';

test('worker refill pairs interleave with the controls without changing the matched host order', () => {
  const masks = ['2-3', '2-5'];
  const rows = refillTrials(masks);
  assert.equal(rows.length, 60);
  assert.equal(new Set(rows.map(r => r.file)).size, 60);
  assert.deepEqual(rows.filter(t => t.refill !== 'low').map(t => t.file), hostTrials(masks).map(t => t.file));
  const order = rows.map(({target, arm, cpus, refill}) => [target, arm, cpus, refill]);
  assert.deepEqual(order.slice(0,10), order.slice(-10).reverse());
  let first = 0;
  for (const [i,t] of rows.entries()) {
    if (t.target === 'direct') assert.equal(t.refill, undefined);
    else if (t.refill === 'low') {
      assert.equal(t.arm, 'rfi');
      const matches = r => r?.refill === 'normal' && r.arm === t.arm && r.cpus === t.cpus &&
        r.scene === t.scene && r.pass === t.pass;
      assert.notEqual(matches(rows[i - 1]), matches(rows[i + 1]));
      if (matches(rows[i + 1])) ++first;
    } else assert.equal(t.refill, 'normal');
  }
  assert.equal(first, 6);
});

function capture() {
  const audioCtx = {currentTime:10};
  const stats = {lowWater:false, boosts:2, resets:1};
  const replay = {epoch:0, appliedEpoch:0};
  const presentation = {stats:replay, reset() { this.stats.epoch++; }};
  const core = {AL:{currentCtx:{audioCtx}}, presentation,
    _DolphinGuestRefill(on) { stats.lowWater = !!on; return 1; },
    UTF8ToString:bytes => bytes, _DolphinWeb_AudioStats:() => JSON.stringify(stats)};
  const window = {EJS_emulator:{Module:core}, scheduledAudio:() => [{}]};
  runInNewContext('(' + observeRefill + ')("low")', {window});
  return {stats, replay, finish:window.finishRefill, reset:() => presentation.reset()};
}

test('the queue reset must be unique and acknowledged and the refill switch must stay selected', () => {
  for (const change of [c => c.stats.resets++, c => c.stats.lowWater = false, c => c.replay.appliedEpoch--]) {
    const c = capture();
    c.reset();
    c.replay.appliedEpoch = 1;
    change(c);
    assert.throws(c.finish, /Incomplete/);
  }
  const c = capture();
  c.reset();
  assert.throws(c.reset, /Repeated/);
  c.replay.appliedEpoch = 1;
  c.stats.boosts += 4;
  assert.deepEqual({...c.finish()}, {start:10, index:1, policy:'low', boosts:4});
});

test('refill timings exclude stale and cancelled buffers and measure queued lead only in gameplay', () => {
  const sample = {refill:{start:10, index:1, policy:'low', boosts:4}, intervals:[
    {at:10, end:10.03, queued:10}, {at:10.01, end:10.01, queued:10},
    {at:10.02, end:10.07, queued:10}, {at:10.09, end:11.5, queued:10.06},
    {at:11.5, end:12, queued:11.46}
  ]};
  const row = refillSummary(sample, 9.9, 11, 12);
  assert.deepEqual(row, {policy:'low', boosts:4, resetMs:100, firstMs:20, startupGapMs:40,
    leadP50Ms:30, leadP95Ms:40});
  const warmup = {seconds:1.1, uncoveredMs:60};
  checkRefill(row, 'low', warmup);
  checkRefill(undefined, undefined, warmup);
  for (const bad of [undefined, {...row, firstMs:41}, {...row, startupGapMs:61}, {...row, boosts:-1},
    {...row, resetMs:1090}, {...row, leadP95Ms:0}, {...row, leadP50Ms:null}])
    assert.throws(() => checkRefill(bad, 'low', warmup), /evidence/);
  for (const policy of [undefined, 'normal'])
    assert.throws(() => checkRefill(row, policy, warmup), /evidence/);
  assert.throws(() => checkRefill({...row, policy:'normal'}, 'normal', warmup), /evidence/);
  sample.refill.index = 4;
  assert.throws(() => refillSummary(sample, 9.9, 11, 12), /Missing/);
});
