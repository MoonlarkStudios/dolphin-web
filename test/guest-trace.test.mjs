import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {beginGuestTrace, guestThreads} from './guest-trace.mjs';
import {cdpDeadline} from './guest-cdp.mjs';

test('a lost CDP reply times out and a failed start releases the diagnostic session',async () => {
  await assert.rejects(cdpDeadline(new Promise(() => {}),5),/diagnostic timeout/);
  const session = new EventEmitter();
  let detached = false;
  session.send = async () => { throw Error('Trace unavailable'); };
  session.detach = async () => { detached = true; };
  await assert.rejects(beginGuestTrace({newBrowserCDPSession:async () => session}),/Trace unavailable/);
  assert.ok(detached);
});

const intervals = [{wall:40}, {wall:50}, {wall:10}];
function marks() {
  const mark = (name, ts, tts, tid = 2) => ({name:'dolphin.' + name, pid:1, tid, ts, tts});
  // Trace batches can arrive out of timestamp order. Only the guest's
  // thread clock is comparable across these intervals.
  return [
    mark('break.0', 1000, 500),
    mark('field.1', 41000, 10500),
    mark('field.2', 91000, 40500),
    mark('break.3', 101000, 50500),
    mark('resume.0', 26000, 999999, 3),
    mark('enter.0', 28000, 1500)
  ];
}

test('direct traces require worker turns and reconcile time before a resume', () => {
  const trace = marks();
  const analyze = () => guestThreads(trace, intervals, 33, {linked:true, direct:true});
  assert.throws(analyze, /worker turn/);
  trace[4].name += '.8';
  assert.throws(analyze, /admission/);
  trace.push({name:'dolphin.admit.8.4000.13000', pid:1, tid:3, ts:21000},
    {name:'dolphin.admit.9.0.0', pid:1, tid:3, ts:64000},
    {name:'dolphin.admit.10.0.0', pid:1, tid:3, ts:92000});
  const {all, admission} = analyze();
  const {priorTurnMs, plannedMs, overshootMs, inTurnMs} = admission.slow;
  assert.deepEqual([priorTurnMs, plannedMs, overshootMs, inTurnMs], [3, 13, 4, 5]);
  assert.equal(priorTurnMs + plannedMs + overshootMs + inTurnMs, all.beforeResumeMs);
  assert.throws(() => guestThreads(trace, intervals, 33, {linked:true}), /worker turn/);
  trace[6].name = 'dolphin.admit.8.reset';
  assert.equal(analyze().admission.slow.resetMs, all.beforeResumeMs);
});

test('guest thread timing separates continuous execution from intervals spanning a resume', () => {
  const timing = guestThreads(marks(), intervals, 33, {linked:true});
  assert.ok(!('pictures' in timing));
  assert.equal(timing.maxSkewMs, 0);
  assert.equal(timing.all.cpuMs, 50);
  assert.deepEqual(timing.slow, {fields:2, resumed:1, wallMs:90, cpuMs:40,
    offCpuMs:50, beforeResumeMs:25, outsideResumeMinMs:25,
    restart:{totalMs:2, p50Ms:2, p95Ms:2, maxMs:2, afterEntryWallMs:13, afterEntryCpuMs:9}});
  assert.equal(timing.slowContinuous.restart, null);
  assert.equal(timing.slowResumed.outsideResumeMinMs, 5);
  assert.equal(timing.slowContinuous.offCpuMs, 20);
});

function observed(kinds) {
  return kinds.map((kind, i) => ({...intervals[i], gpuWait:i / 4, sleep:i / 2,
    picture:{kind, blocks:100 * (i + 1), idle:i, copies:i,
      ...(['fresh','duplicate'].includes(kind) && {held:false, late:i === 1, behind:i, bytes:32*i})}}));
}

test('no scanout and an unfinished swap are distinct from duplicate pictures', () => {
  const data = observed(['noOutput', 'pending', 'fresh']);
  const {pictures:p, all} = guestThreads(marks(), data, 33, {linked:true, periodFields:1});
  assert.equal(p.noOutput.fields, 1);
  assert.equal(p.noOutput.resumed, 1);
  assert.equal(p.pending.fields, 1);
  assert.equal(p.pending.observedSwaps, 0);
  assert.equal(p.fresh.observedSwaps, 1);
  assert.equal(p.fresh.copies, 2);
  assert.equal(p.fresh.slowFields, 0);
  assert.equal(p.fresh.gpuWaitMs, .5);
  assert.equal(p.fresh.sleepMs, 1);
  assert.equal(p.noOutput.cpuMs + p.pending.cpuMs + p.fresh.cpuMs, all.cpuMs);
  assert.equal(p.duplicate.fields, 0);
  assert.deepEqual(p.beforeDuplicate, p.duplicate);
  assert.deepEqual(p.afterDuplicate, p.duplicate);
  assert.deepEqual(p.beforeFresh, p.pending);
  assert.deepEqual(p.afterFresh, p.duplicate);
  delete data[1].picture;
  assert.throws(() => guestThreads(marks(), data, 33, {linked:true}), /picture interval/);
});

test('CPU samples follow the guest entry mark and reconcile across periods and slow fields', () => {
  const symbols = new Map([[1,'CachedInterpreter::Run()'], [2,'CachedInterpreter::ExecuteOneBlock(bool)']]);
  const nodes = [1,2].map(id => ({id, children:id === 1 ? [2] : [],
    callFrame:{scriptId:'1', functionName:'wasm-function[' + id + ']'}}));
  const profile = {startTime:0, endTime:101000, nodes,
    samples:[1,2,1], timeDeltas:[26000,2000,13000]};
  const data = observed(['duplicate', 'fresh', 'duplicate']);
  const t = guestThreads(marks(), data, 33, {linked:true, periodFields:1, cpu:{symbols, profile}});
  assert.equal(t.all.cpuProfile.samples, 2);
  assert.equal(t.slowResumed.cpuProfile.beforeEntryCpuMs, 1);
  assert.equal(t.slowResumed.cpuProfile.estimatedMs.dispatch, 9);
  assert.equal(t.slowContinuous.cpuProfile.estimatedMs.other, 30);
  assert.equal(t.all.cpuProfile.unsampledFields, 1);
  assert.equal(t.all.cpuProfile.estimatedMs.unknown, 10);
  assert.deepEqual(t.periods.map(p => p.slow.cpuProfile?.samples), [1, 1, undefined]);
  const p = t.pictures;
  assert.equal(p.duplicate.fields, 2);
  assert.equal(p.duplicate.behindChunks, 2);
  assert.equal(p.duplicate.blocks, 400);
  assert.equal(p.duplicate.slowFields, 1);
  assert.equal(p.duplicate.cpuProfile.estimatedMs.dispatch, 9);
  assert.equal(p.duplicate.cpuProfile.estimatedMs.unknown, 10);
  // No neighbor at either edge, but both interior links cross a period.
  assert.deepEqual(p.beforeDuplicate, p.fresh);
  assert.deepEqual(p.afterDuplicate, p.fresh);
  assert.equal(p.beforeFresh.cpuProfile.estimatedMs.dispatch, 9);
  assert.equal(p.afterFresh.cpuProfile.estimatedMs.unknown, 10);
});

test('restart latency uses only restarted fields and accepts unordered events', () => {
  const data = marks();
  data[1].name = 'dolphin.break.1';
  data.push({...data[4], name:'dolphin.resume.1', ts:42000},
    {...data[5], name:'dolphin.enter.1', ts:50000, tts:16000});
  const {all} = guestThreads(data.reverse(), intervals, 33, {linked:true});
  assert.equal(all.resumed, 2);
  assert.deepEqual(all.restart, {totalMs:10, p50Ms:2, p95Ms:8, maxMs:8,
    afterEntryWallMs:54, afterEntryCpuMs:33.5});
});

test('a stop on a period boundary belongs to the next period and adds no extra CPU time', () => {
  const data = marks();
  data[0].name = 'dolphin.field.0';
  data[1].name = 'dolphin.break.1';
  data[4].name = 'dolphin.resume.1';
  data[4].ts = 61000;
  Object.assign(data[5], {name:'dolphin.enter.1', ts:62000, tts:12000});
  const t = guestThreads(data, intervals, 33, {linked:true, periodFields:1});
  assert.deepEqual(t.periods.map(p => p.slow.beforeResumeMs), [0, 20, 0]);
  assert.deepEqual(t.periods.map(p => p.all.cpuMs), [10, 30, 10]);
  assert.deepEqual(t.periods.map(p => p.all.restart?.totalMs), [undefined, 1, undefined]);
  assert.deepEqual(t.periods.map(p => p.slow.fields), [1, 1, 0]);
  assert.throws(() => guestThreads(data, intervals, 33, {linked:true, periodFields:2}), /period/);
});

test('a resume span overlapping guest work cannot subtract another field’s off-CPU time', () => {
  const data = marks();
  data[4].ts = 40000;
  data[5].ts = 40500;
  const timing = guestThreads(data, intervals, 33, {linked:true});
  assert.equal(timing.slowResumed.outsideResumeMinMs, 0);
  assert.equal(timing.slow.outsideResumeMinMs, 20);
});

test('standalone accepts continuous fields only and preserves native slow-field classification', () => {
  const standalone = marks().slice(0, 4).map(m => ({...m, name:m.name.replace('break', 'field')}));
  const t = guestThreads(standalone, [{wall:39}, {wall:51}, {wall:10}], 39.5, {linked:false});
  assert.equal(t.maxSkewMs, 1);
  assert.equal(t.slow.fields, 1);
  assert.equal(t.slow.cpuMs, 30);
  assert.equal(t.slowResumed.fields, 0);
  assert.throws(() => guestThreads(marks(), intervals, 33, {linked:false}), /standalone/);
});

test('rejects partial traces, ambiguous pairings, guest clock resets and thread changes', () => {
  for (const change of [
    d => d.splice(1, 1), d => d.push(d[0]), d => d.pop(), d => {d[0].name = 'dolphin.field.0';},
    d => {d[0].name = 'dolphin.field.4';}, d => {d[1].pid++;}, d => {d[1].tid++;},
    d => {delete d[2].tts;}, d => {d[1].tts = 20;}, d => {d[2].ts = 0;},
    d => {d[4].tid = 2;}, d => {d[4].ts = 42000;}, d => {d[4].ts = 900;},
    d => d.splice(4, 1), d => d.push(d[5]), d => {d[5].name = 'dolphin.enter.3';},
    d => {d[5].tid = 3;}, d => {d[5].pid++;}, d => {d[5].ts = 25999;}, d => {d[5].ts = 41001;},
    d => {d[5].tts = 499;}, d => {d[5].tts = 10501;}, d => {delete d[5].tts;},
    d => d.forEach(m => {m.tts = 0;})
  ]) {
    const data = marks();
    change(data);
    assert.throws(() => guestThreads(data, intervals, 33, {linked:true}), /guest/i);
  }
});

test('only retains timing marks, drains final batches, detaches and rejects data loss', async () => {
  for (const dataLossOccurred of [false, true]) {
    const session = new EventEmitter();
    let detached = false;
    session.detach = async () => { detached = true; };
    session.send = async name => {
      if (name === 'Tracing.end') {
        const mark = {...marks()[0], args:{ignored:1}, cat:'blink.user_timing', ph:'I'};
        session.emit('Tracing.dataCollected', {value:[mark, {...mark, name:'noise'}, {...mark, ph:'M'}]});
        session.emit('Tracing.tracingComplete', {dataLossOccurred});
      }
    };
    const finish = await beginGuestTrace({newBrowserCDPSession:async () => session});
    if (dataLossOccurred) await assert.rejects(finish(), /lost events/);
    else assert.deepEqual(await finish(), [marks()[0]]);
    assert.ok(detached);
  }
});
