// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {beginRestoreIo, endRestoreIo} from './restore-io.mjs';

// Each evaluation gets a fresh context. Only the page persists. There are
// deliberately no worker controls, cwrap or game data in this fixture.
function player() {
  const dvd = new Uint32Array(10), efb = new Uint32Array(33), calls = [];
  const core = {
    HEAPU8:new Uint8Array(new SharedArrayBuffer(48)),
    _malloc(bytes) { assert.equal(bytes, 40); return 8; },
    _free(ptr) { assert.equal(ptr, 8); calls.push('free'); },
    _DolphinWeb_HarnessEnabled:() => 0,
    _DolphinWeb_HarnessEfbSyncWords:() => efb.length,
    _DolphinWeb_HarnessEfbSyncWord:i => efb[i],
    _DolphinWeb_HarnessEfbSyncReset() { efb.fill(0, 1); },
    _DolphinWeb_SetDiscReadStatsEnabled(on) { calls.push(on); },
    _DolphinWeb_DiscReadStatsResetMax() { dvd[5] = dvd[9] = 0; },
    _DolphinWeb_DiscReadStats(ptr) { new Uint32Array(core.HEAPU8.buffer, ptr, 10).set(dvd); }
  };
  const window = {EJS_emulator:{Module:core}};
  const evaluate = (fn, at) => structuredClone(runInNewContext('(' + fn + ')()',
    {window, performance:{now:() => at}}));
  return {core, dvd, efb, calls, begin:() => evaluate(beginRestoreIo, 50),
    end:() => evaluate(endRestoreIo, 5350)};
}

test('restore I/O separates cumulative DVD waits across low-word rollover and both EFB paths', () => {
  const {dvd, efb, calls, begin, end} = player();
  dvd.set([43, 0, 0, 0xfffffffe, 1, 2000, 6, 0xffffffff, 0, 900]);
  efb[0] = 1;
  efb[4] = 10;
  begin();
  assert.throws(begin, /busy/);
  dvd.set([45, 0, 0, 98, 2, 70, 7, 19, 1, 20]);
  efb.set([2, 5, 1, 1, 600, 400, 400, 2], 1);
  efb.set([1, 1, 0, 0, 800, 0, 800, 0, 1], 17);
  assert.deepEqual(end(), {elapsedMs:5300,
    dvd:{reads:2, readUs:100, maxReadUs:70, cpuWaits:1, cpuWaitUs:20, maxCpuWaitUs:20},
    efb:{deferred:{flushes:2, copies:5, waitUs:600, maxWaitUs:400, behindUs:400},
      immediate:{flushes:1, copies:1, waitUs:800, maxWaitUs:800, behindUs:0}}});
  assert.throws(end, /Missing/);
  assert.deepEqual(calls, [1, 0, 'free']);
});

test('a fresh EFB header and no waits are valid even after earlier DVD activity', () => {
  const {begin, end, dvd} = player();
  dvd[5] = dvd[9] = 200;
  begin();
  const result = end();
  assert.equal(result.efb.deferred.waitUs, 0);
  assert.equal(result.dvd.maxReadUs, 0);
  assert.equal(result.dvd.maxCpuWaitUs, 0);
});

test('failed setup leaves a busy harness alone and releases allocated scratch', () => {
  const {core, begin, dvd, calls} = player();
  core._DolphinWeb_HarnessEnabled = () => 1;
  assert.throws(begin, /busy/);
  assert.deepEqual(calls, []);
  core._DolphinWeb_HarnessEnabled = () => 0;
  dvd[8] = 2 ** 21;
  assert.throws(begin, /duration/);
  assert.deepEqual(calls, ['free']);
});

test('invalid final counters fail closed and release the DVD observation', () => {
  for (const corrupt of [({dvd}) => dvd[7]--, ({dvd}) => dvd[5]++,
    ({efb}) => efb[0] = 2, ({efb}) => efb.set([1, 1, 1]),
    ({efb}) => efb.set([1, 1, 1, 0, 0, 10, 10, 10, 1])]) {
    const p = player();
    p.dvd[7] = 100;
    p.begin();
    corrupt(p);
    assert.throws(p.end, /counter/);
    assert.deepEqual(p.calls, [1, 0, 'free']);
    assert.throws(p.end, /Missing/);
  }
});
