import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pictureIntervals} from './guest-pictures.mjs';

function capture() {
  // VI 20 is queued during the first field but finishes in the second.
  // No output in field three. VI 22 is still outstanding at the end.
  const recording = {
    boundaries:[
      19, 1, 0xfffffff0, 4500000000, 7,
      20, 1, 0,          4500000010, 9,
      21, 3, 42,         4500000010, 9,
      21, 3, 50,         4500000015, 9,
      22, 3, 65,         4500000017, 10
    ],
    swaps:[2,19,0,0,1, 4,20,2,160,2, 6,21,0,32,1]
  };
  const samples = [{blocks:0xfffffff0,newPresents:601},{blocks:42,newPresents:602},{blocks:65,newPresents:602}];
  const intervals = Array.from({length:4}, (_,i) => ({wall:10+i}));
  return {recording, samples, run:() => pictureIntervals(recording, intervals, samples, 2)};
}

test('VI identity assigns late swaps to their source and keeps the unresolved tail', () => {
  const rows = capture().run();
  assert.deepEqual(rows.map(r => r.picture.kind), ['duplicate','fresh','noOutput','pending']);
  assert.deepEqual(rows[0], {wall:10, picture:{kind:'duplicate', held:true, late:true,
    behind:2, bytes:160, blocks:16, idle:10, copies:2}});
  assert.equal(rows[1].picture.late, false);
  assert.equal(rows[1].picture.behind, 0);
  assert.equal(rows[2].picture.copies, 0);
  assert.equal(rows[2].picture.behind, undefined);
  assert.equal(rows[3].picture.late, undefined);
  assert.equal(rows[3].picture.idle, 2);
});

test('a known duplicate cannot account for a fresh picture while its swap is outstanding', () => {
  const {run, recording} = capture();
  recording.boundaries[11] = 1;
  run();
  recording.swaps[14] = 0;
  assert.throws(run, /fresh-picture/);
});

test('scanout reuse and intervening copies follow the VI even when swaps complete late', () => {
  const {recording,samples} = capture();
  recording.boundaries.length = 15;
  recording.targets = [0, 2, 1];
  recording.swapCopies = [7, 7, 9];
  const run = input => pictureIntervals(input, [{},{}], samples.slice(0,2), 2, true);
  assert.deepEqual(run(recording).map(({picture:p}) => [p.sameTarget,p.betweenSwaps,p.copies]),
    [[true,0,2],[false,2,0]]);
  for (const change of [{targets:[0,0,1]}, {targets:[0,2]}, {swapCopies:[7,6,8]},
    {swapCopies:[7,7,10]}, {swapCopies:[7,7,0xffffffff]}, {swapCopies:undefined}])
    assert.throws(() => run({...recording, ...change}), /scanout/);
});

test('the presentation callback can precede the swap head, but only for outstanding VIs', () => {
  const {run, samples} = capture();
  samples[2].newPresents++;
  run();
  samples[2].newPresents++;
  assert.throws(run, /fresh-picture/);
  samples[2].newPresents -= 2;
  samples[0].newPresents--;
  assert.throws(run, /fresh-picture/);
});

test('rejects missing or torn swaps, gaps, unknown FIFO distances and inconsistent flag combinations', () => {
  for (const [index,value] of [[0,3],[5,2],[6,19],[6,21],[7,0xffffffff],[8,0xffffffff],
    [7,0],[7,1.2],[9,3],[9,-1],[11,23]]) {
    const {recording,run} = capture();
    recording.swaps[index] = value;
    assert.throws(run, /swap|FIFO/);
  }
  for (const swaps of [null, [], [2,19,0,0], [2,19,0,0,1]]) {
    const {recording,run} = capture();
    recording.swaps = swaps;
    assert.throws(run, /swap|picture/);
  }
});

test('rejects resets, missing boundaries, impossible heads and extra block-counter wraps', () => {
  for (const [index,value] of [[0,18],[1,2],[5,21],[6,0],[7,2**32],[8,12],[9,6],
    [10,22],[11,4],[12,43],[13,2**53],[15,20],[21,2],[22,64],[22,65.5]]) {
    const {recording,run} = capture();
    recording.boundaries[index] = value;
    assert.throws(run, /picture|swap/);
  }
  const {recording,run} = capture();
  recording.boundaries[7] = 51;
  assert.throws(run, /block/);
  recording.boundaries.pop();
  assert.throws(run, /boundaries/);
});
