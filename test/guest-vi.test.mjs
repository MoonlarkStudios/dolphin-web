// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizeVi, validateVi} from './guest-vi.mjs';

function capture() {
  const recording = {
    viKinds:12,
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
    w => w[0]++, w => {w[1] = 12;}, w => {w[2] = -1;}, w => {w[5] = 55;},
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
