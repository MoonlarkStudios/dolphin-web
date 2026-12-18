// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {displaySummary, fieldWindow, traceDisplay} from './guest-display.mjs';

const marks = [
  {name:'dolphin.display.start', ts:1000},
  {name:'dolphin.field.0', ts:2000},
  {name:'dolphin.break.1440', ts:32000},
  {name:'dolphin.display.finish', ts:41000}
];
const window = {from:1002, to:1032, driftMs:0.5};
const samples = [
  {kind:'repeat', at:1001, dropped:4},
  {kind:'new', at:1002, dropped:6},
  {kind:'new', at:1012, dropped:7},
  {kind:'repeat', at:1022, dropped:9},
  {kind:'new', at:1032, dropped:9},
  {kind:'new', at:1042, dropped:13}
];

test('clock anchors isolate guest boundaries from page marks', async () => {
  const page = {evaluate:async (_, name) => name === 'start' ? 1001 : 1041.5};
  const trace = await traceDisplay(page, async () => marks);
  assert.deepEqual(await trace.finish(), marks.slice(1, 3));
  assert.deepEqual(trace.summarize(samples, 1), displaySummary(window, samples, 1));
  assert.deepEqual(fieldWindow([...marks].reverse(), 1001, 1041.5), window);
});

test('rejects ambiguous, unbracketed or drifting clocks', () => {
  for (const invalid of [marks.slice(1), [...marks, marks[2]], [...marks, {name:'dolphin.break.0', ts:2000}],
    [...marks.slice(0,3), {name:marks[3].name, ts:31000}]])
    assert.throws(() => fieldWindow(invalid, 1001, 1041), /clock/);
  assert.throws(() => fieldWindow(marks, 1001, 1042.1), /clocks disagree/);
});

test('attributes drops to the reporting swap, excluding warmup and post-window swaps', () => {
  const result = displaySummary(window, samples, 1);
  assert.deepEqual(result, {new:2, repeat:1, older:0, unknown:0, newHz:66.67,
    p95Ms:20, p99Ms:20, longestMs:20, over50Ms:0, dropped:3, priorDrops:5, driftMs:0.5});
});

test('requires complete presentation coverage and a monotone counter', () => {
  for (const frames of [samples.slice(2), samples.slice(0,-1)])
    assert.throws(() => displaySummary(window, frames, 1), /bracket/);
  for (const change of [{dropped:5}, {dropped:NaN}, {at:1023}])
    assert.throws(() => displaySummary(window, samples.with(2, {...samples[2], ...change}), 1), /Invalid/);
  assert.throws(() => displaySummary(window, [...samples, samples[1]], 1), /Invalid presentation clock/);
  assert.throws(() => displaySummary(window, samples.map(s => ({...s, kind:'repeat'})), 1), /tagged frames/);
});
