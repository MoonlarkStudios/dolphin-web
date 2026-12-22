// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {guestCpuSampler, parseGuestSymbols, summarizeCpu} from './guest-cpu.mjs';

const symbols = parseGuestSymbols('1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)\n' +
  '3:DolphinWeb_CachedInterpreterReadU32');
const one = 'r12340000_f12340004', both = 'r12340000_f12340008';
const none = 'r12340000_f1234000c', missing = 'r56780000_f12340004';
const frame = (id, scriptId, functionName, ...children) => ({id, children, callFrame:{scriptId, functionName}});
const nodes = [
  frame(1, 'core', 'wasm-function[1]', 2),
  frame(2, 'core', 'wasm-function[2]', 3, 4, 5, 6, 7, 10, 11, 12),
  frame(3, 'moduleA', one, 9),
  frame(4, 'moduleA', both), frame(5, 'moduleB', both),
  frame(6, 'moduleA', none),
  frame(7, 'moduleA', missing, 8), frame(8, 'moduleA', missing),
  frame(9, 'core', 'wasm-function[3]'),
  frame(10, 'moduleA', 'wasm-function[1]'),
  frame(11, 'moduleB', missing),
  frame(12, 'moduleA', 'r12340000_dispatch')
];
const samples = [3, 4, 5, 6, 7, 8, 9, 10, 3, 7, 11, 12];
const fields = [{ts:0, tts:0}, {ts:8500, tts:4000}, {ts:12500, tts:12000}, {ts:13500, tts:13000}];

function rows(coverage) {
  const profile = {nodes, samples, startTime:0, endTime:fields.at(-1).ts, timeDeltas:samples.map(() => 1000)};
  const take = guestCpuSampler(profile, symbols, fields[0], fields.at(-1), 'core', coverage);
  return fields.slice(1).map((end, i) => ({cpuProfile:take(fields[i], fields[i], end)}));
}

test('partition only fragment leaves by exact masks using each field’s CPU weight', () => {
  const data = rows(new Map([[one, 1], [both, 3], [none, 0]]));
  const total = summarizeCpu(data);
  const periods = data.map(row => summarizeCpu([row]));
  // The same assembler label can appear on multiple stacks and in
  // different scripts. Keep the original function identity for counts.
  assert.deepEqual(periods.map(p => p.coverage), [
    {byFlagsMs:{0:0.5, 1:0.5, 3:1}, unmappedMs:1, unmappedFragments:1},
    {byFlagsMs:{1:2}, unmappedMs:4, unmappedFragments:2},
    {byFlagsMs:{}, unmappedMs:0, unmappedFragments:0}
  ]);
  assert.deepEqual(total.coverage, {byFlagsMs:{0:0.5, 1:2.5, 3:1}, unmappedMs:5, unmappedFragments:2});
  assert.equal(total.fragments.functions, 6);
  assert.equal(total.estimatedMs.fragment, 9);
  assert.equal(total.estimatedMs.memory, 0.5);
  assert.equal(total.estimatedMs.generated, 0.5);
  assert.equal(total.estimatedMs.regionControl, 2);
  for (const {coverage, estimatedMs} of [total, ...periods]) {
    const mappedMs = Object.values(coverage.byFlagsMs).reduce((a, b) => a + b, 0);
    assert.equal(mappedMs + coverage.unmappedMs, estimatedMs.fragment);
  }
  assert.doesNotMatch(JSON.stringify({total, periods}), /moduleA|moduleB|functionId|scriptId|wasm-function|123400|567800/);
});

test('an empty map counts every fragment as unmapped and omission preserves the ordinary report', () => {
  const normal = summarizeCpu(rows());
  const {coverage, ...rest} = summarizeCpu(rows(new Map()));
  assert.deepEqual(coverage, {byFlagsMs:{}, unmappedMs:9, unmappedFragments:6});
  assert.deepEqual(rest, normal);
  assert.ok(!('coverage' in normal));
});

test('reject malformed coverage without using arbitrary values as report keys', () => {
  assert.throws(() => rows({}), /coverage map/);
  for (const flags of [one, null, undefined, -1, 0.5, 0x100000000])
    assert.throws(() => rows(new Map([[one, flags]])), /coverage flags/);
});
