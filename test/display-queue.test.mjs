// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {queueMode, preferOldest, traceQueue, queueSummary} from './display-queue.mjs';

test('the presenter experiment requires a separate display trial', () => {
  assert.equal(queueMode(undefined, false), undefined);
  for (const mode of ['observe','bounded']) {
    assert.equal(queueMode(mode, true), mode);
    assert.throws(() => queueMode(mode, false));
  }
  assert.throws(() => queueMode('other', true));
  assert.throws(() => traceQueue('', 'bounded'), /source/);
});

test('preserve game pacing and catch up after a long gap', () => {
  assert.equal(preferOldest('unpaced', 2, 21, 16.7), 'due');
  for (const input of [[1, 21, 16.7], [2, 26, 33], [2, 16, 8], [2, -1, 16.7],
    [2, 17, null], [2, 17, Infinity], [2, NaN, 16.7]])
    assert.equal(preferOldest('unpaced', ...input), 'unpaced');
  for (const state of ['early','due','late'])
    assert.equal(preferOldest(state, 2, 21, 16.7), state);
});

function sample(extra) {
  const queue = {queued:10, shown:8, dropped:1, caughtUp:1, waiting:1, produced:7,
    presentNoPass:1, attempted:13, rejected:2, droppedNoBeginFrame:0, waitMs:12, kept:0, noEncoder:1, ...extra};
  return {queue, dropped:queue.dropped};
}

test('the first report is the baseline and the change in waiting textures is accounted for', () => {
  const frames = [sample({}), sample({queued:11, shown:9, attempted:14, produced:8, waitMs:17}),
    sample({queued:12, produced:9, shown:10, attempted:16, rejected:3, dropped:2, caughtUp:2, waiting:0})];
  const summary = queueSummary(frames);
  assert.equal(summary.waitP99Ms, 17);
  assert.equal(summary.waitingChange, -1);
  assert.equal(summary.rejected, 1);
  assert.equal(summary.caughtUp, 1);
  assert.equal(summary.shown, 2);
  for (const change of [{waitMs:-1}, {shown:11}, {waiting:1}, {rejected:2},
    {caughtUp:3}, {produced:6}, {attempted:17}]) {
    const copy = structuredClone(frames);
    Object.assign(copy[2].queue, change);
    assert.throws(() => queueSummary(copy));
  }
});

test('invalid intermediate samples cannot cancel before the final report', () => {
  const reports = [sample({}), sample({shown:9, queued:11, attempted:14, produced:8, kept:1}),
    sample({shown:10, queued:12, attempted:16, rejected:3, produced:9, kept:2, noEncoder:2})];
  assert.equal(queueSummary(reports).shown, 2);
  for (const change of [{shown:10}, {produced:7}, {noEncoder:2}, {kept:2}]) {
    const frames = structuredClone(reports);
    Object.assign(frames[1].queue, change);
    assert.throws(() => queueSummary(frames), /progression/);
  }
});

test('split counters partition every missing encoder and only credit queued pictures', () => {
  const common = {split:'on', eligible:0, recovered:0, retired:0, noProof:1, nonAdjacent:0};
  const frames = [sample(common), sample({...common, queued:11, shown:9, attempted:14,
    produced:8, eligible:1, recovered:1})];
  assert.equal(queueSummary(frames).recovered, 1);
  for (const change of [{split:'off'}, {split:undefined}, {eligible:0}, {recovered:0},
    {noProof:0}, {nonAdjacent:1}, {retired:2}, {eligible:2, recovered:2}]) {
    const copy = structuredClone(frames);
    Object.assign(copy[1].queue, change);
    assert.throws(() => queueSummary(copy));
  }
  for (const frame of frames) frame.queue.split = 'off';
  assert.throws(() => queueSummary(frames));
  Object.assign(frames[1].queue, {recovered:0, noEncoder:2, rejected:3, attempted:15});
  assert.equal(queueSummary(frames).eligible, 1);
  assert.throws(() => traceQueue('', 'bounded', 'yes'), /BENCH_SPLIT/);
  assert.throws(() => traceQueue('', 'observe', 'on'), /BENCH_SPLIT/);
});
