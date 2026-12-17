// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizeDeadline, validateDeadline} from './guest-deadline.mjs';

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
  return {recording, thread, run:() => summarizeDeadline(recording, intervals, thread)};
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
