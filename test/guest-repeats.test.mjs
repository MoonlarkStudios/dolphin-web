// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {guestThreads} from './guest-trace.mjs';
import {validateRepeatContext} from './guest-repeats.mjs';

function capture(pattern, breaks = '', options = {}) {
  const marks = [];
  const mark = (name, ts, tts, tid = 2) => marks.push({name:'dolphin.' + name, pid:1, tid, ts, tts});
  const kinds = {F:'fresh', D:'duplicate', H:'duplicate', P:'pending', N:'noOutput'};
  const intervals = [...pattern].map((outcome, i) => {
    const ts = 10000 * (i + 1), tts = 6000 * i;
    const resumed = breaks[i] === 'R' || breaks[i] === 'T';
    mark((resumed ? 'break.' : 'field.') + i, ts, tts);
    mark('admit.' + (i + 1) + (breaks[i] === 'R' ? '.reset' : '.500.1000'), ts + 2000, 0, 3);
    if (resumed) {
      mark('resume.' + i + '.' + (i + 1), ts + 3000, 0, 3);
      mark('enter.' + i, ts + 4000, tts + 500);
    }
    return {wall:10, gpuWait:0, sleep:0, picture:{kind:kinds[outcome], blocks:1, idle:0,
      copies:i % 3, sameTarget:outcome === 'D', betweenSwaps:i % 2,
      ...('FDH'.includes(outcome) && {held:outcome === 'H', behind:1, late:false, bytes:0})}};
  });
  mark('field.' + pattern.length, (pattern.length + 1) * 10000, pattern.length * 6000);
  return guestThreads(marks.reverse(), intervals, 33, {
    linked:true, direct:true, repeatContext:true, periodFields:1, ...options
  });
}

test('repeat spacing distinguishes alternate, clustered and sparse explicit outcomes', () => {
  for (const [pattern, firstDuplicate, lastDuplicate, adjacent, everyOther, longer] of [
    ['FFFF', false, false, 0, 0, 0], ['D', true, true, 0, 0, 0],
    ['FDFDFD', false, true, 0, 2, 0], ['DFDFDF', true, false, 0, 2, 0],
    ['DHFDFFFD', true, true, 1, 1, 1]
  ]) {
    const thread = capture(pattern);
    assert.deepEqual(thread.repeatContext.spacing, {firstDuplicate, lastDuplicate, adjacent, everyOther, longer});
    assert.equal(thread.repeatContext.beforeDuplicate.fields,
      thread.repeatContext.duplicate.fields - Number(firstDuplicate));
    validateRepeatContext(JSON.parse(JSON.stringify(thread)));
  }
});

test('same and preceding fields retain clipped timer and reset costs across period edges', () => {
  const thread = capture('DHFDF', 'T.R..');
  const {duplicate, beforeDuplicate, fresh, beforeFresh} = thread.repeatContext;
  assert.equal(thread.pictures.duplicate.held, 1);
  assert.deepEqual(duplicate.scanout, {sameTarget:2, noCopy:1, sameWithoutCopy:1, multipleCopies:0});
  assert.deepEqual(duplicate.continuous, {fields:2, wallMs:20, cpuMs:12, offCpuMs:8});
  assert.deepEqual(duplicate.resumed, {fields:1, wallMs:10, cpuMs:6, offCpuMs:4});
  assert.deepEqual(duplicate.admission, {resumed:1, matched:1, resets:0, beforeStop:0,
    priorTurnMs:.5, plannedMs:1, overshootMs:.5, inTurnMs:1, resetMs:0, p95OvershootMs:.5});
  assert.equal(beforeDuplicate.fields, 2);
  assert.equal(beforeDuplicate.admission.resetMs, 3);
  assert.equal(beforeDuplicate.admission.resumed, 2);
  assert.equal(fresh.admission.resets, 1);
  assert.equal(beforeFresh.continuous.fields, 2);
  assert.deepEqual([duplicate.zeroCopies, duplicate.oneCopy, duplicate.multipleCopies], [2, 1, 0]);
  assert.deepEqual([beforeDuplicate.zeroCopies, beforeDuplicate.oneCopy, beforeDuplicate.multipleCopies], [1, 0, 1]);
});

test('partial display evidence is only rejected when repeats were requested', () => {
  for (const pattern of ['FFP', 'FNF']) {
    const ordinary = capture(pattern, '', {repeatContext:false});
    assert.ok(!('repeatContext' in ordinary));
    assert.throws(() => capture(pattern), /repeat context/);
  }
  assert.throws(() => guestThreads([{name:'dolphin.field.0', pid:1, tid:2, ts:10, tts:3},
    {name:'dolphin.field.1', pid:1, tid:2, ts:20, tts:9}], [{wall:.01}], 33,
    {linked:false, repeatContext:true}), /requires direct guest pictures/);
});

test('paired outcomes preserve both copy clocks and earlier stalls across period edges', () => {
  const thread = capture('DFDHFFDD', 'T.R..R..', {periodFields:2});
  const {periodDuplicates, gaps, duplicate, fresh} = thread.repeatContext.pairs;
  assert.deepEqual(periodDuplicates, [1, 2, 0, 2]);
  assert.deepEqual(gaps, [[1, 2], [2, 1], [3, 1]]);
  assert.deepEqual(duplicate.noPriorCopy, {
    fields:1, priorResumed:0, priorSlow:0, priorBehind:1,
    sameWithCopy:1, sameWithoutCopy:0, changedWithCopy:0, changedWithoutCopy:0,
    twoBack:{fields:1, resumed:1, slow:0, behind:1, cpuMs:6, wallMs:10, beforeResumeMs:3}
  });
  assert.deepEqual(duplicate.priorCopy, {
    fields:3, priorResumed:2, priorSlow:0, priorBehind:3,
    sameWithCopy:0, sameWithoutCopy:2, changedWithCopy:1, changedWithoutCopy:0,
    twoBack:{fields:3, resumed:1, slow:0, behind:3, cpuMs:18, wallMs:30, beforeResumeMs:3}
  });
  assert.equal(fresh.noPriorCopy.fields, 2);
  assert.equal(fresh.noPriorCopy.twoBack.fields, 1);
  assert.equal(fresh.noPriorCopy.changedWithoutCopy, 1);
  validateRepeatContext(JSON.parse(JSON.stringify(thread)), {requirePairs:true});
});

test('archived reports remain readable but new runs require complete, consistent pairs', () => {
  const thread = capture('DFDHFFDD', 'T.R..R..', {periodFields:2});
  for (const change of [
    x => x.periodDuplicates[0]--, x => x.gaps[1][1]++, x => x.gaps[2][0]++,
    x => x.gaps.reverse(), x => x.gaps.push([4, 0]), x => x.duplicate.priorCopy.priorResumed--,
    x => x.duplicate.noPriorCopy.fields++, x => x.fresh.noPriorCopy.changedWithoutCopy--,
    x => {x.duplicate.priorCopy.sameWithoutCopy--; x.duplicate.priorCopy.changedWithCopy++;},
    x => x.fresh.noPriorCopy.twoBack.fields++, x => {x.duplicate.noPriorCopy.twoBack.cpuMs = null;},
    x => {x.duplicate.noPriorCopy.twoBack.cpuMs = 1e9;}, x => x.duplicate.noPriorCopy.twoBack.slow++,
    x => {x.duplicate.priorCopy.twoBack.beforeResumeMs = 31;}, x => {delete x.fresh.noPriorCopy;}
  ]) {
    const copy = structuredClone(thread);
    change(copy.repeatContext.pairs);
    assert.throws(() => validateRepeatContext(copy), /repeat context/);
  }
  delete thread.repeatContext.pairs;
  validateRepeatContext(thread);
  assert.throws(() => validateRepeatContext(thread, {requirePairs:true}), /repeat context/);
});

test('repeat validation rejects drift in picture, admission, thread or context evidence', () => {
  for (const change of [
    t => t.all.cpuMs++, t => t.admission.all.overshootMs++, t => t.repeatContext.fresh.scanout.sameWithoutCopy++,
    t => t.pictures.duplicate.observedSwaps--, t => t.pictures.beforeDuplicate.offCpuMs++,
    t => t.repeatContext.spacing.everyOther++, t => {t.repeatContext.spacing.lastDuplicate = true;},
    t => t.repeatContext.beforeFresh.zeroCopies++, t => t.repeatContext.beforeDuplicate.resumed.fields--,
    t => t.repeatContext.duplicate.admission.plannedMs++, t => t.repeatContext.fresh.continuous.cpuMs++,
    t => {t.repeatContext.beforeFresh.resumed.cpuMs = null;},
    t => {t.repeatContext.duplicate.admission.p95OvershootMs = NaN;}
  ]) {
    const thread = capture('DHFDF', 'T.R..');
    change(thread);
    assert.throws(() => validateRepeatContext(thread), /repeat context/);
  }
});
