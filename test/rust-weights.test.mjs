// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cpuGroups} from './guest-cpu.mjs';
import {coverageMap, coverageSummary, sourceSummary} from './rust-regions/weights.mjs';
import {trials} from './rust-regions/gameplay.mjs';

function capture() {
  const window = scale => {
    const estimatedMs = Object.fromEntries(cpuGroups.map(key => [key, 0]));
    estimatedMs.fragment = 8 * scale;
    estimatedMs.unknown = 2 * scale;
    const fragments = {functions:4, top1Ms:4 * scale, top10Ms:8 * scale, top100Ms:8 * scale};
    const coverage = {unmappedMs:scale, unmappedFragments:1,
      byFlagsMs:{0:scale, 41:4 * scale, 112:2 * scale}};
    return {fields:scale, cpuMs:10 * scale,
      cpuProfile:{samples:10 * scale, unsampledFields:0, beforeEntryCpuMs:0, estimatedMs, fragments, coverage}};
  };
  return {all:window(2), periods:[{all:window(1)}, {all:window(1)}]};
}

test('sampled coverage keeps the original compiler and never produces a timing triple', () => {
  const schedule = trials('8-11', 'coverage');
  assert.deepEqual(trials('8-11', 'source'), schedule);
  assert.equal(schedule.length, 10);
  for (const scene of 'ABCDE')
    assert.deepEqual(schedule.filter(t => t.scene === scene).map(t => t.kind), ['sample','cpp']);
});

test('source classes partition sampled CPU and conserve the claimed entries and modules', () => {
  const thread = capture();
  for (const {cpuProfile:p} of [thread.all, ...thread.periods.map(period => period.all)]) {
    const v = p.coverage.byFlagsMs;
    p.coverage.byFlagsMs = {0:v[0], 1:v[41], 7:v[112]};
  }
  const counts = Array(15).fill(0);
  counts[0] = counts[1] = counts[7] = 1;
  const identity = {compilerVersion:0x72800025, layout:12, codegenMask:2, stateLayout:[0,4,752,1]};
  const report = {counts, identity, groups:2, entries:4, directGroups:1};
  const run = rustSource => sourceSummary(thread, {rustSource, modules:2, entries:4});
  const {byFamily, bodyPercent, unmatchedPercent} = run(report);
  assert.equal(bodyPercent, 80);
  assert.equal(unmatchedPercent, 10);
  assert.deepEqual(byFamily.direct, {bodies:1, percent:40});
  assert.deepEqual(byFamily.integer, {bodies:1, percent:20});
  assert.equal(Object.values(byFamily).reduce((sum, row) => sum + row.percent, 0), 70);
  for (const change of [{groups:1}, {entries:3}, {counts:counts.slice(1)}, {counts:Array(15).fill(0)},
    {counts:counts.with(7, 0)}, {counts:counts.with(2, 2)}, {directGroups:2}, {directGroups:0},
    {identity:{...identity, compilerVersion:37}}, {identity:{...identity, stateLayout:[0]}}])
    assert.throws(() => run({...report, ...change}), /source coverage/);
  assert.throws(() => sourceSummary(capture(), {rustSource:report, modules:2, entries:4}), /source coverage/);
});

test('a complete function name identifies one mask including zero', () => {
  const item = ['r80000000_f80000004', 0];
  assert.equal(coverageMap([item]).get(item[0]), 0);
  const nodes = (...ids) => ids.map(scriptId => ({callFrame:{functionName:item[0], scriptId}}));
  assert.equal(coverageMap([item], nodes('a', 'a')).get(item[0]), 0);
  assert.equal(coverageMap([item], nodes('a', 'b', 'a')).size, 0);
  assert.equal(coverageMap([item], nodes('')).size, 0);
  for (const entries of [[], [item, item], [['bad', 0]], [[item[0], -1]], [[item[0], 128]], [[item[0], 1.5]]])
    assert.throws(() => coverageMap(entries), /coverage/);
});

test('overlapping eligibility and size shares preserve one vote per sample', () => {
  assert.deepEqual(coverageSummary(capture()), {
    samples:20, bodyPercent:80, unmatchedPercent:10, anyPercent:60, nonePercent:10,
    eligiblePercent:{registers:40, branches:0, guards:0, forward:40, tables:20}, sizePercent:[10,40,0,20]
  });
});

test('coverage rejects mixed windows, impossible weights, unknown bits and missing links', () => {
  for (const change of [
    c => { c.byFlagsMs[127] = 1; },
    c => { c.byFlagsMs[128] = 0; },
    c => { c.byFlagsMs[41] = NaN; },
    c => { c.unmappedFragments = 0; },
    c => { c.unmappedFragments = 5; },
    c => { c.unmappedMs = -1; },
    c => { c.byFlagsMs[41] -= 1; c.byFlagsMs[0] += 1; }
  ]) {
    const thread = capture();
    change(thread.periods[0].all.cpuProfile.coverage);
    assert.throws(() => coverageSummary(thread));
  }
  const thread = capture();
  for (const {cpuProfile:p} of [thread.all, ...thread.periods.map(p => p.all)])
    p.coverage = {byFlagsMs:{}, unmappedMs:p.estimatedMs.fragment, unmappedFragments:4};
  assert.throws(() => coverageSummary(thread), /No matched/);
});
