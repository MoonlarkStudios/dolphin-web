// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../scripts/player-package.mjs';
import {options} from './endurance.mjs';
import {dispatchSamples, dispatchSymbols} from './region-split/dispatch.mjs';

const bytes = Buffer.from('1:CachedInterpreter::Run()\n2:CachedInterpreter::ExecuteOneBlock(bool)\n' +
  '3:(anonymous namespace)::RegionChainNext(int)\n');
const receipt = {archive:'a', symbols:digest(bytes)};

test('dispatch profiling requires a matching archive, symbols and restore trace', () => {
  const env = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'bundle',
    ENDURANCE_DISPATCH_PROFILE:'1', ENDURANCE_AUDIO_TRACE:'fields'};
  assert.throws(() => options({...env, ENDURANCE_SPLIT_BYTES:'0'}), /DISPATCH_PROFILE/);
  const profile = {...env, ENDURANCE_RESTORE_PROFILE:'1'};
  assert.throws(() => options(profile), /DISPATCH_PROFILE/);
  assert.equal(options({...profile, ENDURANCE_SPLIT_BYTES:'0'}).dispatchProfile, true);
  assert.throws(() => dispatchSymbols('b', bytes, receipt), /Repackage/);
  assert.throws(() => dispatchSymbols('a', Buffer.alloc(0), receipt), /Repackage/);
});

const bounds = {start:{ts:100}, end:{ts:300}};
function data() {
  const node = (id, functionName, scriptId, ...children) => ({id, children, callFrame:{scriptId, functionName}});
  const nodes = [
    node(1, '(root)', '0', 2, 9),
    node(2, 'wasm-function[1]', '1', 3),
    node(3, 'wasm-function[2]', '1', 4, 7, 8),
    node(4, 'r00000001_f00000002', '2', 5),
    node(5, 'r00000001_f00000003', '2', 6),
    node(6, 'wasm-function[3]', '1'),
    node(7, 'r00000001_inner', '2'),
    node(8, 'wasm-function[2]', '2'),
    node(9, 'r00000001_f00000004', '2')
  ];
  return {symbols:dispatchSymbols('a', bytes, receipt), scriptId:'1', profile:{
    nodes, startTime:0, endTime:400, samples:[7,3,7,4,6,9,8,7],
    timeDeltas:[99,1,120,-30,45,10,10,45]
  }};
}

test('signed sample times, loop ancestry and script identity bound the exclusive counts', () => {
  const {summary, owners} = dispatchSamples(data(), bounds);
  assert.deepEqual(summary, {samples:6, distinct:2,
    counts:{outside:1, execute:1, lookup:0, chain:1, slow:0, core:0,
      dispatch:0, inner:1, exit:0, fragment:1, anonymous:1, other:0}});
  assert.deepEqual(owners.sort(), ['r00000001_f00000002','r00000001_f00000003']);
  assert.ok(!JSON.stringify(summary).includes('r0000'));
});

test('missing named frames or the wrong guest worker cannot produce a dispatch report', () => {
  const capture = data();
  assert.throws(() => dispatchSamples({...capture, scriptId:'2'}, bounds), /execution loop/);
  capture.profile.nodes[3].callFrame.functionName = 'wasm-function[3]';
  assert.throws(() => dispatchSamples(capture, bounds), /No named/);
});
