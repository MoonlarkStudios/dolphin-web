// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkScheduler, schedulerTrials} from './compare-scheduler.mjs';
import {msrComparison} from './compare-msr.mjs';
import {guestThreads} from './guest-trace.mjs';
import {replayTrial} from './playback-fixture.mjs';

const schedule = {order:'scheduler', scenes:'ABCDE', affinity:['2-3','2-5']};

test('stress pairs reverse around both cadences with unique report names', () => {
  const rows = schedulerTrials(schedule.affinity);
  assert.equal(rows.length, 16);
  assert.equal(new Set(rows.map(r => r.scene + r.arm + r.suffix)).size, 16);
  const names = rows.map(r => [r.scene, r.arm, r.cpus].join('/'));
  assert.deepEqual(names.slice(0,4), ['D/fe/2-3','D/msr/2-5','D/msr/2-3','D/fe/2-5']);
  assert.deepEqual(names.slice(-4).reverse(), names.slice(0,4));
  assert.deepEqual(names.slice(4,-4), ['A/msr/2-3','A/msr/2-5','B/msr/2-5','B/msr/2-3',
    'E/msr/2-3','E/msr/2-5','C/msr/2-5','C/msr/2-3']);
  schedulerTrials(['0,2', '0,2,4,6']);
  for (const masks of [['1,2','1-4'], ['0-1','1-4'], ['0-2','0-3'], ['0-1','0-99999999'],
    ['1-2', '1,1,2,3'], ['2-1','1-4'], ['1-2','1-3,4'], ['2-3'], ['-a','1-4']])
    assert.throws(() => schedulerTrials(masks));
});

function capture(scene, arm, suffix, cpus) {
  const row = replayTrial(scene, arm === 'msr' ? 'region-msr' : 'region-fe', arm === 'msr' ? 25 : 23);
  const marks = [];
  const mark = (name, ts, tid, tts) => marks.push({name:'dolphin.' + name, ts, tid, pid:1, tts});
  const intervals = Array.from({length:1440}, (_,i) => {
    mark('field.' + i, 10000 + i * 16000, 2, i * 10000);
    mark('admit.' + (i + 1) + '.500.1000', 12000 + i * 16000, 3, 0);
    const fresh = scene === 'D' ? i !== 600 : row.guest.newPresents === 1440 || i % 2 === 0;
    return {wall:16, gpuWait:0, sleep:0, picture:{kind:fresh ? 'fresh' : 'duplicate', blocks:1,
      idle:0, copies:+fresh, sameTarget:!fresh, betweenSwaps:+fresh, held:false, behind:1, bytes:0, late:false}};
  });
  mark('field.1440', 10000 + 1440 * 16000, 2, 1440 * 10000);
  row.guest.thread = guestThreads(marks, intervals, 33, {linked:true, direct:true, periodFields:240,
    repeatContext:true, scheduler:() => ({cpusAllowedList:cpus, startBracketMs:50, endBracketMs:51,
      runQueueMinMs:200, runQueueMaxMs:220, otherOffCpuMinMs:8420, otherOffCpuMaxMs:8440, polls:502, pollCpuMs:42,
      voluntaryMin:4, voluntaryMax:8, involuntaryMin:3, involuntaryMax:6})});
  return row;
}

test('only matched scheduler reports are accepted and no instrumented run is scored', () => {
  const results = msrComparison()(capture, schedule);
  assert.equal(results.length, 16);
  assert.ok(results.every(r => r.speedPercent === null && r.offCpuMs === 8640));
  const row = capture('D', 'fe', '', '2-3');
  assert.throws(() => msrComparison()(() => row, {...schedule, affinity:undefined, order:'forward'}), /probes/);
  for (const changes of [{cpusAllowedList:'2-5'}, {voluntaryMin:9}, {involuntaryMax:NaN},
    {startBracketMs:251}, {otherOffCpuMinMs:-1}, {runQueueMaxMs:221}, {polls:0}, {pollCpuMs:-1}]) {
    const thread = structuredClone(row.guest.thread);
    Object.assign(thread.scheduler, changes);
    assert.throws(() => checkScheduler(thread, '2-3'), /scheduler/);
  }
});
