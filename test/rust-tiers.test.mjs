// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {tierGroup} from './rust-regions/coverage.js';
import {collect} from './rust-regions/tier-log.mjs';
import {checkpoints, observations} from './rust-regions/tier-window.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

function group(start = 4, count = 6) {
  const inputs = Array.from({length:count}, (_, i) => ({
    entry:start + 4 * i, entries:[start + 4 * i], code:new Uint8Array(120 + i),
    relocs:[{kind:'import', name:'x'}, {kind:'import', name:i ? 'y' : 'x'}, {kind:'dispatch'}]
  }));
  inputs[2].entries.unshift(start - 4);
  const before = structuredClone(inputs);
  const result = tierGroup(inputs);
  assert.deepEqual(inputs, before);
  return result;
}

function line(index, bytes, module = '0x100', tier = 'Liftoff') {
  return '[pid=42][out] Compiled function ' + module + '#' + index + ' using ' + tier +
    ', took 16 μs and 19320 bytes; bodysize ' + bytes + ' codesize 168';
}

const records = (module, n = 6) => Array.from({length:n}, (_, i) => line(i + 6, i + 120, module));

function sample(lines, groups = [group()]) {
  const log = collect();
  for (const s of lines) log.line(s);
  return log.finish(groups);
}

test('tiers use the original body order after helper imports, chaining and three local functions', () => {
  const {bodies, first} = group();
  assert.equal(first, 6);
  assert.deepEqual(bodies[0], ['r00000000_f00000004', 120]);
  const {launch, masks} = sample([line(5,22), ...records(), line(7,121,'0x100','TurboFan')]);
  assert.deepEqual([...masks.values()], [1,3,1,1,1,1]);
  assert.equal(launch.matched, 1);
  assert.equal(launch.records, 8);
  assert.throws(() => rustRoutes(new Map(), 'tiers', 'registers'), /original/);
});

test('partial, conflicting, reused and ambiguous module signatures lose attribution', () => {
  for (const lines of [records().slice(1), [...records(), line(6,121)],
    [...records(), ...records('0x200')], [...records(), line(12,126)],
    [...records(), line(2,22)], [...records(), line(7,121,'0x100','unknown')]])
    assert.throws(() => sample(lines));
  assert.throws(() => sample(records(), [group(), group(100)]));
  assert.throws(() => sample(records(), [group(), group(100,7)]));
  assert.throws(() => sample([...records(), line(6,120)]));
  assert.throws(() => sample(records(), [group(), group()]));
  assert.throws(() => sample(records('0x100',5), [group(4,5)]));
  assert.throws(() => sample([]));
});

test('a conflicting module cannot suppress or receive the weight of another module', () => {
  const {launch, masks} = sample([...records(), ...records('0x200'), line(6,777,'0x200')]);
  assert.equal(launch.conflicts, 1);
  assert.equal(launch.matched, 1);
  assert.equal(masks.size, 6);
});

test('receipt timestamps survive out-of-order compilation records', () => {
  let clock = 0;
  const trace = collect(() => ++clock);
  trace.line(line(6,120,'0x100','TurboFan'));
  for (const s of records()) trace.line(s);
  trace.line(line(7,121,'0x100','TurboFan'));
  const {turboFan, masks} = trace.finish([group()]);
  assert.deepEqual([...turboFan.values()], [1,2]);
  assert.deepEqual([...masks.values()], [3,3,1,1,1,1]);
});

const marks = Array.from({length:7}, (_, i) => ({
  name:'dolphin.' + (i % 2 ? 'field.' : 'break.') + i * 240, ts:(i + 1) * 1000
}));

test('period boundaries must be complete, ordered in time and unique', () => {
  const times = checkpoints(marks.toReversed().concat({name:'dolphin.resume.240', ts:2010}));
  assert.deepEqual(times, marks.map(m => m.ts));
  assert.throws(() => checkpoints(marks.slice(1)));
  assert.throws(() => checkpoints([...marks, marks[0]]));
  assert.throws(() => checkpoints([...marks.slice(1), {...marks[0], ts:2000}]));
});

test('period weights use strict receipt cutoffs and retain unmatched CPU', () => {
  const names = group().bodies.map(([name]) => name);
  const sample = {names, times:checkpoints(marks)};
  const masks = new Map(names.slice(0,4).map((name, i) => [name, i === 3 ? 1 : 3]));
  const turboFan = new Map([[names[0], 50], [names[1], 100], [names[2], 2000]]);
  const profile = n => ({estimatedMs:{fragment:6*n}, fragments:{functions:6},
    coverage:{unmappedMs:n, unmappedFragments:1, byFlagsMs:{0:n,1:n,2:n,3:n,4:n}}});
  const thread = {all:{cpuProfile:profile(6)}, periods:Array.from({length:6},
    () => ({all:{fields:240, wallMs:1, cpuProfile:profile(1)}}))};
  const events = {masks, turboFan};
  const read = () => observations(thread, sample, events, 100, 8000);
  assert.deepEqual(read(), {fragmentMs:36, beforeRestoreMs:6, beforeGameplayMs:12, beforePeriodMs:16,
    estimatedMsByObservedCompilers:{unknown:12, liftoffOnly:6, turboFanOnly:0, both:18}});
  assert.throws(() => observations(thread, sample, events, 1000, 8000), /clock/i);
  assert.throws(() => observations(thread, sample, events, 100, 7000), /clock/i);
  assert.throws(() => observations(thread, sample, {masks:new Map(), turboFan:new Map()}, 100, 8000),
    /No matched/);
  thread.periods[0].all.cpuProfile.coverage.byFlagsMs[0] = 2;
  thread.periods[0].all.cpuProfile.coverage.byFlagsMs[1] = 0;
  assert.throws(read, /period weights/);
});
