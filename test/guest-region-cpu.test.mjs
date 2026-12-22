// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {guestCpuSampler, parseGuestSymbols, summarizeCpu} from './guest-cpu.mjs';

const symbols = parseGuestSymbols(String.raw`1:CachedInterpreter::Run()
2:CachedInterpreter::ExecuteOneBlock(bool)
3:(anonymous namespace)::TryRunRegion(PowerPC::PowerPCState&, CPU::State const*)
4:(anonymous namespace)::RegionChainNext(int)
5:(anonymous namespace)::FindRegionIndexSlow(unsigned int, (anonymous namespace)::RegionLookupSlot&)
6:DolphinWeb_RegionChainHelper
7:(anonymous namespace)::RegionChainSlow(PowerPC::PowerPCState const&, unsigned int)
8:DolphinWeb_CachedInterpreterStfs
9:DolphinWeb_CachedInterpreterFmr
10:DolphinWeb_CachedInterpreterInterpret
11:DolphinWeb_JitRegionChainStats`);
const frame = (id, scriptId, functionName, ...children) => ({id, children, callFrame:{scriptId, functionName}});
const core = (id, index, ...children) => frame(id, 'core', 'wasm-function[' + index + ']', ...children);
const name = 'r00000004_f0000000c';
const first = {ts:0, tts:0};
function sampler(nodes, samples, last) {
  const profile = {nodes, samples, startTime:0, endTime:last.ts, timeDeltas:samples.map(() => 1000)};
  return guestCpuSampler(profile, symbols, first, last, 'core');
}

test('named leaves, core helpers and unresolved samples partition the guest CPU clock', () => {
  const nodes = [
    frame(0, '0', '(root)', 1, 19),
    core(1, 1, 2),
    core(2, 2, 3, 14, 15, 16, 17, 18),
    core(3, 3, 4),
    frame(4, 'region', 'r00000004_dispatch', 5),
    frame(5, 'region', 'r00000004_inner', 6),
    frame(6, 'region', name, 7, 8, 9, 10, 11, 12, 13),
    core(7, 4), core(8, 5), core(9, 6), core(10, 7),
    core(11, 8), core(12, 9), core(13, 10),
    frame(14, 'region', 'r00000004_exit'),
    frame(15, 'region', 'wasm-function[4]'),
    frame(16, 'core', name),
    frame(17, 'region', name + '_suffix'),
    frame(18, '', name),
    frame(19, 'region', name)
  ];
  const last = {ts:20000, tts:18000};
  const take = sampler(nodes, Array.from({length:18}, (_, i) => i + 2), last);
  const cpuProfile = take(first, {ts:1500, tts:1000}, last);
  const summary = summarizeCpu([{cpuProfile}]);
  assert.equal(summary.samples, 17);
  assert.equal(summary.beforeEntryCpuMs, 1);
  assert.deepEqual(summary.estimatedMs, {generated:1, fragment:1, regionControl:3, chain:5,
    runner:0, dispatch:0, joinBoundary:0, lookup:0, interpreter:1, memory:1,
    floatingPoint:1, jit:0, timing:0, other:0, unknown:4});
  assert.deepEqual(summary.fpEntryMs, {Fmr:1});
  assert.equal(summary.beforeEntryCpuMs + Object.values(summary.estimatedMs).reduce((a,b) => a + b), 18);
  assert.doesNotMatch(JSON.stringify({cpuProfile, summary}), /r00000004|wasm-function|RegionChain/);
});

test('rank fragments across stacks by weighted CPU, keeping distinct scripts and anonymous code separate', () => {
  const leaves = Array.from({length:100}, (_, i) =>
    frame(10 + i, 'first', 'r00000004_f' + (i + 100).toString(16).padStart(8, '0')));
  const ids = leaves.map(n => n.id);
  const nodes = [
    core(1, 1, 2), core(2, 2, 3, 4, 5, 6, ...ids),
    frame(3, 'first', name),
    frame(4, 'second', name),
    frame(5, 'first', 'wasm-function[1]'),
    core(6, 11, 7), frame(7, 'first', name),
    ...leaves
  ];
  const next = {ts:4500, tts:4000}, last = {ts:106000, tts:54500};
  const take = sampler(nodes, [3,7,4,5,...ids,4], last);
  const summary = summarizeCpu([{cpuProfile:take(first, first, next)}, {cpuProfile:take(next, next, last)}]);
  assert.equal(summary.estimatedMs.fragment, 53.5);
  assert.deepEqual(summary.fragments, {functions:102, top1Ms:2, top10Ms:7.5, top100Ms:52.5});
  assert.deepEqual(summary.generated, {functions:1, top1Ms:1, top10Ms:1, top100Ms:1});
  assert.doesNotMatch(JSON.stringify(summary), /first|second|functionId|r00000004/);
});
