// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {recoverSplit} from './display-split.mjs';

// Drive the injected hooks with the worker's command order and cursor semantics.
function replay() {
  const self = {}, ring = {}, dev = {}, current = {};
  let epoch = 1;
  function restore(data) { epoch = data.epoch; }
  function publishWgpuReadIndex() {}
  function drain(read, ops, opts = {}) {
    const write = (read + ops.length + (opts.more || 0)) >>> 0;
    const initialRead = read;
    const {direct = true, wgpuPresentVsync = true, wgpuReplayFatal, wgpuLoadFenceActive,
      visualCadenceSlot, hardwareInputMarkerApplied, reason = 'explicit',
      endedFramebufferId = 0, lastBackbufferTexture = current,
      wgpuUploadTransport = 'queue', pendingMappedDestroyUploads, submittedPresent = false} = opts;
    const wgpuVsync = {current:opts.texture || current};
    const webGpuObjects = {bindGroupSamplingMasks:new Map()};
    let enc = null, pass = null, shown = 0, lastSubmitFailureReason = null;
    function submitEnc() {
      const ok = enc && !opts.fail;
      enc = null;
      return Boolean(ok);
    }
    for (const op of ops) {
      if (op === 'end') {
        const recordIndex = read;
        enc = {};
        pass = {end() { if (opts.threw) throw Error('end failed'); }};
        try { pass.end(); } catch (e) {}
        pass = null;
        if (opts.replaceEncoder) enc = {};
      }
      if (op === 'destroy') {
        const {id = 1, tag = 3, resource = {}} = opts;
        if ([1, 2, 3].includes(tag)) {
          if (tag === 3) webGpuObjects.bindGroupSamplingMasks.delete(id);
        }
      }
      if (op === 'present') {
        lastSubmitFailureReason = opts.lastSubmitFailureReason ?? 'no-command-encoder';
        const presentTexture = wgpuVsync.current;
        if (!submittedPresent) {
          // Ordinary rejection.
        } else ++shown;
      }
      read = (read + 1) >>> 0;
    }
    if (enc) {
      submitEnc("drain-boundary", true);
    }
    publishWgpuReadIndex(ring, read);
    return shown;
  }
  return {drain, restore, split};
}

function worker(enabled = true) {
  const source = recoverSplit(replay.toString(), enabled);
  return runInNewContext(source + '\nreplay()');
}

test('only the next adjacent present can use the proof, including across uint32 wrap', () => {
  for (const enabled of [false, true]) {
    const {drain, split} = worker(enabled);
    drain(0xffffffff, ['end']);
    drain(0, []);
    assert.equal(drain(0, ['present']), Number(enabled));
    assert.equal(drain(0, ['present']), 0);
    assert.equal(split.eligible, 1);
    assert.equal(split.recovered, Number(enabled));
    assert.equal(split.retired, 0);
    assert.equal(split.noProof, 1);
    assert.equal(split.nonAdjacent, 0);
  }
});

test('requires a successful explicit fb0 close on the same submitted encoder', () => {
  for (const opts of [{fail:true}, {threw:true}, {replaceEncoder:true}, {reason:'implicit'},
    {endedFramebufferId:1}, {lastBackbufferTexture:{}}, {direct:false}, {wgpuPresentVsync:false}]) {
    const {drain, split} = worker();
    drain(0, ['end'], opts);
    assert.equal(drain(1, ['present']), 0);
    assert.equal(split.noProof, 1);
  }
});

test('disallows intervening commands or a discontinuous cursor', () => {
  for (const [before, start, after] of [
    [['end', 'other'], 2, ['present']],
    [['end'], 1, ['other', 'present']],
    [['end'], 2, ['present']]
  ]) {
    const {drain, split} = worker();
    drain(0, before);
    assert.equal(drain(start, after), 0);
    assert.equal(split.nonAdjacent, before.length === 1 ? 1 : 0);
    assert.equal(split.noProof, before.length === 1 ? 0 : 1);
  }
});

test('restore invalidates pending proof even if the epoch repeats', () => {
  const {drain, restore, split} = worker();
  drain(0, ['end']);
  restore({epoch:1});
  assert.equal(drain(1, ['present']), 0);
  assert.equal(split.noProof, 1);
});

test('requires unchanged texture, device, command ring and epoch', () => {
  for (const key of ['texture', 'dev', 'ring', 'epoch']) {
    const {split} = worker();
    const encoder = {}, texture = {}, dev = {}, ring = {};
    split.commit({encoder, next:1, texture}, encoder, 1, ring, dev, 0);
    const prior = split.take();
    prior[key] = {};
    assert.equal(split.accept(prior, 1, 1, ring, dev, 0, texture, true), false);
    assert.equal(split.noProof, 1);
  }
});

test('unsafe replay, genuine failures and successful presents never qualify', () => {
  for (const opts of [{wgpuReplayFatal:{}}, {wgpuLoadFenceActive:true},
    {hardwareInputMarkerApplied:true}, {visualCadenceSlot:{}},
    {lastSubmitFailureReason:'submit-error'}, {submittedPresent:true}]) {
    const {drain, split} = worker();
    drain(0, ['end']);
    assert.equal(drain(1, ['present'], opts), opts.submittedPresent ? 1 : 0);
    assert.equal(split.eligible, 0);
    assert.equal(split.noProof, opts.submittedPresent || opts.lastSubmitFailureReason ? 0 : 1);
  }
});

test('only contiguous retirement records may bridge the pass and present', () => {
  for (const enabled of [true, false]) {
    for (const tag of [1, 2, 3]) {
      const {drain, split} = worker(enabled);
      drain(0xfffffffd, ['end', 'destroy'], {tag});
      drain(0xffffffff, ['destroy', 'destroy'], {tag});
      drain(1, []);
      drain(1, ['destroy'], {tag});
      assert.equal(drain(2, ['destroy', 'present'], {tag}), Number(enabled));
      assert.equal(split.eligible, 1);
      assert.equal(split.recovered, Number(enabled));
      assert.equal(split.retired, Number(enabled));
      assert.equal(split.take(), null);
    }
  }
});

test('unverified retirement cannot advance or carry the proof', () => {
  for (const opts of [{id:0}, {tag:4}, {resource:null}, {pendingMappedDestroyUploads:true},
    {wgpuUploadTransport:'mapped'}, {wgpuReplayFatal:{}}, {wgpuLoadFenceActive:true},
    {texture:{}}, {direct:false}, {wgpuPresentVsync:false}]) {
    for (const stage of ['boundary', 'carry', 'present']) {
      const {drain, split} = worker();
      if (stage === 'boundary') drain(0, ['end', 'destroy'], opts);
      else drain(0, ['end']);
      if (stage === 'carry') drain(1, ['destroy'], opts);
      const shown = stage === 'present' ? drain(1, ['destroy', 'present'], opts) : drain(2, ['present']);
      assert.equal(shown, 0);
      assert.equal(split.retired, 0);
      assert.equal(split.take(), null);
    }
  }
});

test('partial drains, intervening work, cursor discontinuity and restore discard retirement proof', () => {
  for (const scenario of ['partial', 'other', 'jump', 'restore', 'already presented']) {
    const {drain, restore, split} = worker();
    drain(0, ['end', 'destroy']);
    if (scenario === 'partial') drain(2, ['destroy'], {more:1});
    if (scenario === 'other') drain(2, ['destroy', 'other', 'destroy']);
    if (scenario === 'jump') drain(3, ['destroy']);
    if (scenario === 'restore') {
      drain(2, ['destroy']);
      restore({epoch:1});
    }
    if (scenario === 'already presented') drain(2, ['present', 'destroy'], {submittedPresent:true});
    assert.equal(split.take(), null);
  }
});

test('rejects source drift and non-boolean switches', () => {
  assert.throws(() => recoverSplit(replay.toString(), '0'), /boolean/);
  assert.throws(() => recoverSplit('', true), /Unexpected split/);
  assert.throws(() => recoverSplit(replay.toString().repeat(2), true), /Unexpected split/);
});
