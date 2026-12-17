// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizeVi, validateVi} from './guest-vi.mjs';

function capture() {
  const recording = {
    viKinds:21,
    boundaries:Array.from({length:5}, (_, i) => [80 + i, 0, 0, 0, 0]).flat(),
    vi:[
      81,2,60, 81,3,62, 81,1,70, 81,4,71, 81,4,73, 81,0,100,
      82,1,70, 82,2,85, 82,3,86, 82,0,100, // finish after VI edge, no write
      83,2,10, 83,1,15, 83,3,70, 83,1,70, 83,4,70, 83,2,80, 83,0,100,
      84,4,20, 84,0,100 // rewrite with no VI interrupt and no following field
    ]
  };
  const intervals = Array.from({length:4}, (_, i) => ({
    picture:{kind:i % 2 ? 'duplicate' : 'fresh', sameTarget:Boolean(i % 2)}
  }));
  const thread = {
    pictures:{fresh:{fields:2}, duplicate:{fields:2}, beforeDuplicate:{fields:2}, afterDuplicate:{fields:1}},
    repeatContext:{fresh:{scanout:{sameTarget:0}}, duplicate:{scanout:{sameTarget:2}}}
  };
  const run = () => summarizeVi(recording, intervals, thread);
  return {recording, intervals, thread, run};
}

test('VI events separate delayed finishes from missing or repeated guest writes', () => {
  const {run, thread} = capture();
  const vi = run();
  assert.deepEqual(vi.beforeDuplicate, vi.fresh);
  assert.equal(vi.duplicate.sameWithoutWrite, 1);
  assert.equal(vi.duplicate.write.withoutVi, 1);
  assert.equal(vi.duplicate.finish.afterTicks, 15);
  assert.equal(vi.duplicate.ack.afterTicks, 16);
  assert.equal(vi.fresh.write.events, 3);
  assert.equal(vi.fresh.write.afterTicks, 1);
  const next = vi.afterDuplicate;
  assert.equal(next.multipleVi, 1);
  assert.equal(next.viLeadTicks, 30);
  assert.equal(next.finish.both, 1);
  assert.equal(next.finish.beforeTicks, 60);
  assert.equal(next.finish.afterTicks, 10);
  assert.equal(next.ack.before, 1);
  assert.equal(next.write.after, 1);
  assert.equal(next.write.afterTicks, 0);
  assert.equal(validateVi({...thread, vi}), vi);
});

test('VI diagnostics reject partial, out-of-order, misaligned and malformed captures', () => {
  for (const mutate of [
    w => w.pop(), w => w.splice(-3), w => w.splice(0), w => w.push(85,1,1),
    w => w[0]++, w => {w[1] = 21;}, w => {w[2] = -1;}, w => {w[5] = 55;},
    w => {w[1] = 0;}, w => {w[17] = 0;}, w => {w[2] = 1.5;}, w => {w[2] = 2**32;}
  ]) {
    const {recording, run} = capture();
    mutate(recording.vi);
    assert.throws(run, /VI event/);
  }
});

test('VI summaries conserve swap outcomes, event partitions and timing bounds', () => {
  for (const mutate of [
    g => g.fields++, g => g.noVi--, g => g.finish.before++, g => g.ack.events--,
    g => g.sameWithoutWrite--, g => g.write.absent++, g => g.multipleVi += 2,
    g => g.viLeadTicks = 201, g => g.ack.afterTicks = 31, g => g.finish.beforeTicks++,
    g => g.write.firstTicks = 201, g => g.ack.events = NaN
  ]) {
    const {run, thread} = capture();
    const vi = run();
    mutate(vi.duplicate);
    assert.throws(() => validateVi({...thread, vi}), /VI event/, String(mutate));
  }
});

test('PE delivery is independent of token edges, guest clears and masked finishes', () => {
  const {recording, run, thread} = capture();
  recording.vi = [
    81,7,60, 81,5,60, 81,6,62, 81,1,70, 81,4,71, 81,0,100,
    82,1,70, 82,8,85, 82,10,85, 82,0,100,
    83,11,5, 83,7,10, 83,9,10, 83,1,70, 83,4,71, 83,0,100,
    84,4,20, 84,0,100
  ];
  const vi = run();
  assert.equal(vi.fresh.tokenDelivery.before, 2);
  assert.equal(vi.fresh.tokenMasked.before, 1);
  assert.equal(vi.fresh.token.beforeTicks, 10);
  assert.equal(vi.fresh.tokenAck.beforeTicks, 8);
  assert.equal(vi.duplicate.finishDelivery.afterTicks, 15);
  assert.equal(vi.duplicate.finishMasked.after, 1);
  assert.equal(vi.duplicate.finish.events, 0);
  assert.equal(vi.afterDuplicate.pollingToken.before, 1);
  assert.equal(vi.afterDuplicate.token.events, 0);
  vi.fresh.tokenMasked.events = 3;
  assert.throws(() => validateVi({...thread, vi}), /VI event/);
});

test('VI rejects stale traces and masked events without a matching CPU delivery', () => {
  for (const prefix of [[81,9,10], [81,7,10, 81,10,10], [81,8,10, 81,10,11]]) {
    const {recording, run} = capture();
    recording.vi.unshift(...prefix);
    assert.throws(run, /VI event/);
  }
  const {recording, run} = capture();
  delete recording.viKinds;
  assert.throws(run, /VI event/);
});

test('post-copy requests distinguish queued work, latched guest reads and clear across scanouts', () => {
  const {recording, run, thread} = capture();
  recording.vi = [
    // Queued at VI, delivered masked in the same tick, observed twice.
    81,18,60, 81,7,60, 81,9,60, 81,15,60, 81,12,62, 81,16,62, 81,14,64, 81,4,72, 81,0,100,
    // A second request can arrive while the first remains latched.
    82,20,55, 82,6,56, 82,17,56, 82,13,58, 82,14,59, 82,7,65, 82,15,65, 82,0,100,
    // An unrelated delivery does not clear an outstanding post-copy batch.
    83,7,10, 83,12,12, 83,16,12, 83,19,15, 83,6,17, 83,17,17, 83,4,20, 83,0,100,
    84,1,35, 84,0,100
  ];
  const vi = run();
  assert.equal(vi.fresh.queuedAtVi, 1);
  assert.equal(vi.fresh.latchedAtVi, 1);
  assert.equal(vi.duplicate.bothAtVi, 1);
  assert.equal(vi.duplicate.neitherAtVi, 1);
  assert.equal(vi.fresh.postCopyDelivery.after, 1);
  assert.equal(vi.fresh.postCopyDelivery.afterTicks, 0);
  assert.equal(vi.fresh.postCopyRead.events, 2);
  assert.equal(vi.afterDuplicate.postCopyRead.beforeTicks, 3);
  assert.equal(vi.duplicate.postCopyAck.afterTicks, 1);
  assert.equal(vi.duplicate.tokenPoll.after, 1);
  assert.equal(vi.duplicate.tokenReread.after, 1);
  assert.equal(vi.fresh.tokenReread.after, 1);
  assert.equal(vi.afterDuplicate.latchedAtVi, 1);
  for (const mutate of [
    g => g.bothAtVi++, g => g.latchedAtVi--, g => g.postCopyRead.events++,
    g => g.tokenReread.events += 2, g => g.postCopyDelivery.events += 2
  ]) {
    const copy = structuredClone(vi);
    mutate(copy.fresh);
    assert.throws(() => validateVi({...thread, vi:copy}), /VI event/, String(mutate));
  }
});

test('VI reader accepts inherited latches and rejects fabricated reads, markers and clears', () => {
  const {recording, run} = capture();
  recording.vi.unshift(81,12,1, 81,16,1, 81,6,2, 81,17,2);
  assert.equal(run().fresh.postCopyAck.before, 1);
  for (const prefix of [
    [81,15,5], [81,16,5], [81,17,5], [81,14,5], [81,7,4, 81,15,5],
    [81,7,4, 81,15,4, 81,13,5], [81,7,4, 81,15,4, 81,6,5],
    [81,7,4, 81,15,4, 81,12,5], [81,7,4, 81,15,4, 81,1,5],
    [81,6,4, 81,19,5], [81,13,4, 81,14,5, 81,14,6]
  ]) {
    const invalid = capture();
    invalid.recording.vi.unshift(...prefix);
    assert.throws(invalid.run, /VI event/, String(prefix));
  }
  recording.viKinds = 12;
  assert.throws(run, /VI event/);
});
