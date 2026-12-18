// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {preViBudget, summarizeDeadline, validateDeadline} from './guest-deadline.mjs';

function capture() {
  const recording = {
    leadHalfLines:8,
    xfb:[1,0,0,5, 2,0,0,4, 3,0,0,1, 4,0,0,0, 5,0,0,5, 6,0,0,6],
    deadline:[
      1,3,0,0,0,0,0,0, // opening, no pair
      2,4,2,5,2,2,1,2, // A held, next B, copy retired by VI but token still queued
      3,3,1,5,1,1,1,1, // B selected on next output
      4,4,1,5,2,4,1,3, // later token at forecast, uncertain at VI
      5,2,1,1,0,0,0,0, // missing copy, no matching forecast
      6,0,4,0,0,0,0,0  // no VI and no following swap
    ]
  };
  const intervals = [false, true, false, false, false, true].map(repeat => ({
    picture:{kind:repeat ? 'duplicate' : 'fresh'}
  }));
  const thread = {
    xfb:{fresh:{fields:4, next:{tail:0, same:2}}, duplicate:{fields:2, next:{tail:1, same:0}}},
    vi:{fresh:{fields:4, noVi:0, multipleVi:0}, duplicate:{fields:2, noVi:1, multipleVi:0}}
  };
  return {recording, thread, run:(us, wall) => summarizeDeadline(recording, intervals, thread, us, wall)};
}

test('compare copy and token submission at the candidate point and the VI edge', () => {
  const {run, thread} = capture();
  const deadline = run();
  const {fresh, duplicate} = deadline;
  assert.equal(duplicate.target.following, 1);
  assert.equal(duplicate.candidates.token.queued, 1);
  assert.equal(duplicate.candidates.fromQueued.following.token.queued, 1);
  assert.equal(duplicate.candidates.fromQueued.following.copy.retired, 1);
  assert.equal(duplicate.candidates.fromQueued.current.token.fields, 0);
  assert.equal(duplicate.atVi.copy.retired, 1);
  assert.equal(duplicate.atVi.token.queued, 1);
  assert.equal(fresh.match.noCopy, 1);
  assert.equal(fresh.candidates.token.later, 1);
  assert.equal(fresh.atVi.token.uncertain, 1);
  assert.equal(fresh.pre.token.retired, 1);
  assert.equal(validateDeadline({...thread, deadline}), deadline);
});

test('candidate transitions retain field identity when the marginal counts are identical', () => {
  const {recording, run} = capture();
  // Two current targets. Both copies retire by VI. Only one token was
  // queued at prediction. Exchange its outcome with the other token.
  recording.deadline.splice(16, 16, 3,4,1,5,2,2,1,1, 4,4,1,5,2,4,1,2);
  const a = run().fresh;
  recording.deadline[23] = 2;
  recording.deadline[31] = 1;
  const b = run().fresh;
  assert.deepEqual(a.candidates.token, b.candidates.token);
  assert.deepEqual(a.atVi.token, b.atVi.token);
  assert.equal(a.candidates.fromQueued.current.token.queued, 0);
  assert.equal(a.candidates.fromQueued.current.token.retired, 1);
  assert.equal(b.candidates.fromQueued.current.token.queued, 1);
  assert.equal(b.candidates.fromQueued.current.copy.retired, 2);
  assert.equal(b.candidates.fromQueued.following.token.fields, 0);
  recording.deadline[23] = 3;
  assert.equal(run().fresh.candidates.fromQueued.current.token.uncertain, 1);
});

test('ambiguous tokens and excluded forecasts cannot supply queued token evidence', () => {
  const {recording, run} = capture();
  recording.deadline.splice(8, 16, 2,4,2,4,2,0,2,0, 3,3,1,5,2,2,2,2);
  const {fresh, duplicate} = run();
  assert.equal(duplicate.candidates.fromQueued.following.copy.queued, 1);
  assert.equal(duplicate.candidates.fromQueued.following.token.fields, 0);
  assert.equal(fresh.pre.token.queued, 1);
  assert.equal(fresh.candidates.fromQueued.current.token.fields, 0);
});

test('reject missing, misattributed and impossible queued transitions in saved reports', () => {
  for (const corrupt of [
    q => delete q.following,
    q => q.following.token.fields++,
    q => q.following.token.queued++,
    q => { q.following.token.queued--; q.following.token.later++; },
    q => { q.following.token.queued--; q.following.token.unavailable++; },
    q => { q.following.token.queued--; q.following.token.retired++; },
    q => { q.following.copy.fields--; q.following.copy.retired--; },
    q => { q.current.token = q.following.token; q.following.token = q.current.copy; }
  ]) {
    const {run, thread} = capture();
    const deadline = run();
    corrupt(deadline.duplicate.candidates.fromQueued);
    assert.throws(() => validateDeadline({...thread, deadline}), /deadline/, String(corrupt));
  }
});

test('reject impossible orders, wrong associations, unpaired timings and invalid FIFO groups', () => {
  for (const corrupt of [
    a => a.pop(), a => a[0]++, a => a[1] = 0, a => a[2]++, a => a[10]--, a => a[11]--,
    a => a[12] = 4, a => a[13]--, a => a[14] = 4, a => a[15] = 4, a => a[23]++,
    a => a[28] = 8, a => a[35]++, a => a[36]++, a => a[41]++, a => a[43]++
  ]) {
    const {recording, run} = capture();
    corrupt(recording.deadline);
    assert.throws(run, /deadline/, String(corrupt));
  }
  for (const corrupt of [
    g => g.fields++, g => g.target.opening--, g => g.match.unique++, g => g.edge.multipleVi++,
    g => g.pre.token.later++, g => g.pre = null, g => g.atVi.copy.retired--,
    g => { g.candidates.token.later--; g.candidates.token.queued++; }
  ]) {
    const {thread, run} = capture();
    const deadline = run();
    corrupt(deadline.fresh);
    assert.throws(() => validateDeadline({...thread, deadline}), /deadline/, String(corrupt));
  }
  const {recording, run} = capture();
  recording.leadHalfLines = 7;
  assert.throws(run, /deadline/);
});

test('pre-VI waits are opt-in only for scheduled direct unmatched diagnostics', () => {
  const variant = {mode:29, unmatched:true, build:'direct-regions'};
  const opts = {variant, scheduling:true};
  assert.equal(preViBudget(undefined, {}), 0);
  for (const text of ['0', '1', '250', '500']) assert.equal(preViBudget(text, opts), Number(text));
  for (const text of ['', ' 1', '-1', '01', '1.1', '501', '1e2', 250])
    assert.throws(() => preViBudget(text, opts), /BENCH_PRE_VI_US/);
  for (const bad of [{variant}, {scheduling:true}, {...opts, variant:{...variant, mode:28}},
      {...opts, variant:{...variant, build:'worker-regions'}}])
    assert.throws(() => preViBudget('250', bad), /BENCH_PRE_VI_US/);
});

function trial() {
  const c = capture();
  // VI ID, paired, outcome, needed, advanced during wait, by VI, slices, requested and elapsed us.
  c.recording.handoff = {budgetUs:250, rows:[
    1,0,0,0,0,0,0,0,0,
    2,1,5,20,4,6,2,100,290,
    3,0,0,0,0,0,0,0,0,
    4,1,4,8,8,8,1,50,56,
    5,0,6,2,1,0,1,50,53, // predicted edge did not arrive on time
    6,0,0,0,0,0,0,0,0
  ]};
  return c;
}

test('handoff charges unsuccessful and unpaired work and includes late wakeups', () => {
  const {run, thread} = trial();
  const deadline = run(250, 1);
  const {total, fresh, duplicate, unpaired} = deadline.handoff;
  assert.equal(total.attempts, 3);
  assert.equal(total.advancedChunks, 13);
  assert.equal(total.requestedUs, 200);
  assert.equal(total.elapsedUs, 399);
  assert.equal(total.overshootUs, 40);
  assert.equal(total.maxUs, 290);
  assert.equal(fresh.reached, 1);
  assert.equal(fresh.byVi, 1);
  assert.equal(duplicate.timeouts, 1);
  assert.equal(duplicate.byViChunks, 6);
  assert.equal(duplicate.advancedChunks, 4);
  assert.equal(unpaired.interrupted, 1);
  assert.equal(unpaired.byViChunks, 0);
  assert.equal(validateDeadline({...thread, deadline}, 250, 1), deadline);
});

test('a no-wait control observes the same eligibility and natural progress', () => {
  const {recording, run} = trial();
  const raw = recording.handoff;
  raw.budgetUs = 0;
  raw.rows.splice(9, 9, 2,1,3,20,0,6,0,0,0);
  raw.rows.splice(27, 18, 4,1,1,0,0,0,0,0,0, 5,0,2,2,0,0,0,0,0);
  const {total} = run(0, 1).handoff;
  assert.equal(total.control, 1);
  assert.equal(total.drained, 1);
  assert.equal(total.blocked, 1);
  assert.equal(total.byViChunks, 6);
  assert.equal(total.attempts, 0);
  assert.equal(total.elapsedUs, 0);
  raw.rows[17]++;
  assert.throws(() => run(0, 1), /handoff/);
});

test('handoff rejects mismatched budgets and impossible wait and retirement evidence', () => {
  const {run} = trial();
  assert.throws(() => run(0, 1), /handoff/);
  assert.throws(() => run(250, 0.1), /handoff/);
  assert.throws(() => capture().run(0, 1), /handoff/);
  for (const corrupt of [
    a => a.pop(), a => a[9]++, a => a[10]++, a => a[11] = 7, a => a[11] = 3,
    a => a[12] = 6, a => a[13] = 7, a => a[14] = 20, a => a[15] = 6,
    a => a[16] = 101, a => a[17] = 10, a => a[17] = NaN, a => a[31]--,
    a => a[37]++, a => a[41]++, a => a.fill(0, 10, 18)
  ]) {
    const {recording, run} = trial();
    corrupt(recording.handoff.rows);
    assert.throws(() => run(250, 1), /handoff/, String(corrupt));
  }
  for (const corrupt of [
    h => h.fresh.attempts++, h => h.total.pauses--, h => h.duplicate.advancedChunks++,
    h => h.total.maxUs++, h => h.unpaired.byVi++, h => h.fresh.overshootUs++
  ]) {
    const {thread, run} = trial();
    const deadline = run(250, 1);
    corrupt(deadline.handoff);
    assert.throws(() => validateDeadline({...thread, deadline}, 250, 1), /handoff/, String(corrupt));
  }
});
