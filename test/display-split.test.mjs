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
  function drain(read, ops, opts = {}) {
    const write = (read + ops.length) >>> 0;
    const initialRead = read;
    const {direct = true, wgpuPresentVsync = true, wgpuReplayFatal, wgpuLoadFenceActive,
      visualCadenceSlot, hardwareInputMarkerApplied, reason = 'explicit',
      endedFramebufferId = 0, lastBackbufferTexture = current,
      lastSubmitFailureReason = 'no-command-encoder', submittedPresent = false} = opts;
    const wgpuVsync = {current};
    const pass = {end() { if (opts.threw) throw Error('end failed'); }};
    let enc = null, shown = 0;
    function submitEnc() {
      const ok = enc && !opts.fail;
      enc = null;
      return Boolean(ok);
    }
    for (const op of ops) {
      if (op === 'end') {
        const recordIndex = read;
        enc = {};
        try { pass.end(); } catch (e) {}
        if (opts.replaceEncoder) enc = {};
      }
      if (op === 'present') {
        const presentTexture = current;
        if (!submittedPresent) {
          // Ordinary rejection.
        } else ++shown;
      }
      read = (read + 1) >>> 0;
    }
    if (enc) {
      submitEnc("drain-boundary", true);
    }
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
    assert.equal(split.nonAdjacent, 1);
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

test('rejects source drift and non-boolean switches', () => {
  assert.throws(() => recoverSplit(replay.toString(), '0'), /boolean/);
  assert.throws(() => recoverSplit('', true), /Unexpected split/);
  assert.throws(() => recoverSplit(replay.toString().repeat(2), true), /Unexpected split/);
});
