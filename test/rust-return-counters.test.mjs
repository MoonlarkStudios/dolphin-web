// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {returnDifference,returnSnapshot} from './rust-regions/return-counters.js';

test('private return snapshots accept idle and complete cuts up to the safe integer limit',() => {
  const zero = returnSnapshot(() => 0n);
  assert.deepEqual(zero,[0,0,0,0]);
  const limit = Number.MAX_SAFE_INTEGER;
  const full = returnSnapshot(i => [BigInt(limit),1n,BigInt(limit)-3n,2n][i]);
  assert.deepEqual(full,[limit,1,limit-3,2]);
  assert.deepEqual(returnDifference(zero,zero),zero);
  assert.deepEqual(returnDifference(zero,full),full);
  assert.deepEqual(returnDifference(full,full),zero);
});

test('each late outcome requires a retry even with an unchanged attempt count',() => {
  for (const outcome of [1,2,3]) {
    const live = [4n,1n,1n,1n];
    let reads = 0;
    const result = returnSnapshot(i => {
      const value = live[i];
      if (i === outcome && !reads++) ++live[outcome];
      return value;
    });
    assert.ok(reads >= 2);
    assert.deepEqual(result,live.map(Number));
  }
});

test('a balanced but stale sample retries when another call starts during the read',() => {
  const live = [1n,0n,1n,0n];
  const result = returnSnapshot(i => {
    const value = live[i];
    if (i === 3 && !value) {
      ++live[0];
      ++live[3];
    }
    return value;
  });
  assert.deepEqual(result,[2,0,1,1]);
});

test('private return snapshots bound retries and refuse overflow, invalid reads and regressions',() => {
  let reads = 0;
  assert.throws(() => returnSnapshot(i => {
    if (++reads > 2048) throw Error('Unbounded retries');
    return i === 0 ? 1n : 0n;
  }),/snapshot drift/);
  assert.throws(() => returnSnapshot(i => i === 2 ? 1n : 0n),/snapshot drift/);
  for (const value of [0,undefined,null,'0',-1n,2n**53n]) {
    for (const slot of [0,1,2,3])
      assert.throws(() => returnSnapshot(i => i === slot ? value : 0n),/counter/);
  }
  let first = true;
  assert.throws(() => returnSnapshot(i => {
    if (i === 0 && first) {
      first = false;
      return 1n;
    }
    return 0n;
  }),/counter/);
});

test('private return differences require complete, monotone snapshots in all four bins',() => {
  const before = [6,1,3,2], after = [12,2,5,5];
  assert.deepEqual(returnDifference(before,after),[6,1,2,3]);
  for (const regressed of [[5,1,3,1],[12,0,7,5],[12,5,2,5],[12,5,6,1]])
    assert.throws(() => returnDifference(before,regressed),/counter/);
  // Equal deficits in both snapshots would cancel in a delta-only check.
  assert.throws(() => returnDifference([7,1,3,2],[13,2,5,5]),/counter/);
  for (const bad of [
    [],new Array(4),[6,1,3],[6,1,3,2,0],Object.assign([...before],{extra:0}),
    [6,-1,3,4],[6,1.5,2.5,2],[6,1,NaN,2],[6,1,3,2n],[2**53,0,2**53,0]
  ]) {
    assert.throws(() => returnDifference(bad,after),/counter/);
    assert.throws(() => returnDifference(before,bad),/counter/);
  }
});
