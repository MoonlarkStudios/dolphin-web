// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {guestTask, observedWork, schedulerBounds, startGuestScheduler} from './guest-scheduler.mjs';

test('unmarked VI edges only report the work between observed task readings',() => {
  const data = samples();
  const result = observedWork(data,first,last);
  assert.deepEqual(result.inside,{minSpanMs:959,maxSpanMs:961,cpuMs:680,runQueueMs:30,
    slices:28,voluntary:19,involuntary:9});
  assert.equal(result.enclosing.cpuMs,720);
  const noWait = observedWork(data.map(row => ({...row,wait:0})),first,last);
  assert.equal(noWait.enclosing.runQueueMs,null);
  assert.equal(noWait.inside.cpuMs,680);
  assert.equal(observedWork([data[0],data[2],data[4]],first,last).inside,null);
  assert.throws(() => observedWork(data.slice(1),first,last),/brackets/);
  assert.throws(() => observedWork(data,last,first),/interval/);
});

const first = {ts:100000, tts:50000}, last = {ts:1100000, tts:750000};
function samples() {
  const sample = (ms, cpu, wait, voluntary, involuntary) => ({
    start:ms * 1000, end:ms * 1000 + 1000, cpusAllowedList:'2-3,6',
    cpu:cpu * 1e6, wait:wait * 1e6, voluntary, involuntary, slices:voluntary + involuntary + 1
  });
  return [sample(80, 40, 10, 2, 1), sample(120, 60, 12, 4, 2), sample(600, 400, 27, 13, 8),
    sample(1080, 740, 42, 23, 11), sample(1120, 760, 46, 25, 12)];
}

test('scheduler accounts for both unsampled edges of the exact VI span', () => {
  const data = samples();
  // A read spanning a mark is neither a lower nor an upper bound.
  data.splice(1, 0, {...data[0], start:99500, end:100500, wait:11e6});
  assert.deepEqual(schedulerBounds(data, first, last), {cpusAllowedList:'2-3,6',
    startBracketMs:41, endBracketMs:41, runQueueMinMs:30, runQueueMaxMs:36,
    otherOffCpuMinMs:264, otherOffCpuMaxMs:270,
    voluntaryMin:19, voluntaryMax:23, involuntaryMin:9, involuntaryMax:11});
});

test('scheduler rejects gaps, clock disagreements and changes during capture', () => {
  const analyze = data => schedulerBounds(data, first, last);
  assert.throws(() => analyze(samples().slice(1)), /coverage/);
  assert.throws(() => analyze(samples().slice(0, -1)), /coverage/);
  assert.throws(() => analyze(samples().filter((_, i) => i !== 1)), /coverage/);
  assert.throws(() => schedulerBounds(samples(), first, {...last, tts:800000}), /clocks disagree/);
  for (const key of ['start', 'cpu', 'wait', 'slices', 'voluntary', 'involuntary']) {
    const data = samples();
    data[2][key] = 0;
    assert.throws(() => analyze(data), /reset/);
  }
  const changed = samples();
  changed[2].cpusAllowedList = '0-7';
  assert.throws(() => analyze(changed), /affinity/);
});

test('unavailable counters and impossible wait are not counted as other off-CPU time', () => {
  const analyze = waits => schedulerBounds(samples().map((s, i) => ({...s, wait:waits[i] * 1e6})), first, last);
  assert.throws(() => analyze([0, 0, 0, 0, 0]), /accounting/);
  assert.throws(() => analyze([1, 2, 100, 303, 305]), /accounting/);
  assert.equal(analyze([1, 3, 100, 300, 305]).otherOffCpuMinMs, 0);
});

test('only local Chromium renderer tasks are eligible', {skip:process.platform !== 'linux'}, async () => {
  await assert.rejects(startGuestScheduler({send:async method => {
    assert.equal(method, 'SystemInfo.getProcessInfo');
    return {processInfo:[{type:'browser', id:process.pid}, {type:'renderer', id:'self'}]};
  }}), /No readable renderer/);
});

test('resolve worker IDs only through an unambiguous mapping within the traced renderer', () => {
  const guest = {pid:85, tids:[101, 5]}, mark = {pid:85, tid:5};
  const other = {pid:86, tids:[102, 5]};
  const resolve = tasks => guestTask(tasks, mark, mark);
  assert.equal(resolve([other, guest]), guest);
  assert.throws(() => resolve([other]), /missing|ambiguous/i);
  assert.throws(() => resolve([guest, {pid:85, tids:[5]}]), /ambiguous/);
  assert.throws(() => guestTask([guest], mark, {...mark, tid:101}), /ambiguous/);
});
