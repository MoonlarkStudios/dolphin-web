import assert from 'node:assert/strict';
import {test} from 'node:test';
import {summarizeAdmission} from './guest-admission.mjs';

const turn = (n, ts, late, delay) => ({
  pid:1, tid:3, ts, name:'dolphin.admit.' + n + '.' + late + (late === 'reset' ? '' : '.' + delay)
});
const resume = (turn, ts) => ({pid:1, tid:3, ts, turn});
function capture() {
  const boundaries = new Map([10, 50, 70, 90, 135, 175].map((t, i) => [i, {pid:1, tid:2, ts:t * 1000}]));
  const intervals = [40, 20, 20, 45, 40].map(wall => ({wall}));
  const admits = [
    turn(13, 5000, 'reset'), // warmup
    turn(14, 18000, 3000, 8000), // 5 ms planned, 3 ms late
    turn(15, 48000, 1000, 9000), // overlaps the stop, 2 ms of in-turn work after it
    turn(16, 73000, 7000, 6000), // 4 ms of lateness happened before the stop
    turn(17, 96000, -500, 3500), // armed at 93 ms, callback 0.5 ms early
    turn(18, 139000, 'reset'),
    turn(19, 175000, 500, 1000)  // excluded end boundary
  ];
  const resumes = new Map([resume(14, 19000), resume(15, 52000), resume(16, 76000),
    resume(17, 97000), resume(18, 142000)].map((r, i) => [i, r]));
  return {admits, boundaries, resumes, intervals};
}

const analyze = ({admits, boundaries, resumes, intervals}) =>
  summarizeAdmission(admits, boundaries, resumes, intervals, 33);

test('direct admission accounts only for time inside each stopped interval', () => {
  const data = capture();
  data.admits.reverse();
  const result = analyze(data);
  assert.equal(result.turns, 5);
  assert.deepEqual(result.all, {
    resumed:5, matched:4, resets:1, beforeStop:1,
    priorTurnMs:3, plannedMs:8, overshootMs:6, inTurnMs:7, resetMs:7, p95OvershootMs:3
  });
  assert.deepEqual(result.slow, {
    resumed:3, matched:2, resets:1, beforeStop:0,
    priorTurnMs:3, plannedMs:8, overshootMs:3, inTurnMs:2, resetMs:7, p95OvershootMs:3
  });
});

test('late arming of a zero-delay callback is prior work, not planned timer delay', () => {
  const data = capture();
  data.admits[1] = turn(14, 18000, 1000, 0);
  data.resumes = new Map([[0, resume(14, 19000)]]);
  const result = analyze(data);
  assert.deepEqual(result.slow, {
    resumed:1, matched:1, resets:0, beforeStop:0,
    priorTurnMs:7, plannedMs:0, overshootMs:1, inTurnMs:1, resetMs:0, p95OvershootMs:1
  });
});

test('continuous intervals have turns but no admission delays, including at the slow threshold', () => {
  const data = capture();
  data.resumes.clear();
  const result = analyze(data);
  assert.equal(result.turns, 5);
  assert.equal(result.all.resumed, 0);
  assert.equal(result.all.p95OvershootMs, null);
  data.intervals[0].wall = 33;
  data.resumes.set(0, resume(14, 19000));
  assert.equal(analyze(data).slow.resumed, 0);
});

test('direct turns require a complete measured span, one host and monotonic sequences', () => {
  for (const change of [
    a => a.splice(0), a => a.splice(2, 1), a => a.push(a[4]),
    a => {a[0].ts = -1;}, a => {a[2].ts = a[3].ts;}, a => {a[1].ts = 80000;},
    a => {a[2].pid++;}, a => {a[2].tid++;}, a => a.forEach(t => {t.tid = 2;}),
    a => {a[3].name = 'dolphin.admit.16.9007199254740992.0';},
    a => {a[2].name = 'dolphin.admit.15.3.5.1';},
    a => {a[2].name = 'dolphin.admit.15.3';},
    a => {a[2].name = 'dolphin.admit.15.reset.100';},
    a => {a[2].name = 'dolphin.admit.15.0.-500';},
    a => {a[2].name = 'dolphin.admit.15.-501.500';},
    a => {a[2].name = 'dolphin.admit.15.0.48001';},
    a => {a[2].name = 'dolphin.admit.15.0.9007199254740992';},
    a => a.forEach(t => {t.ts += 200000;})
  ]) {
    const data = capture();
    data.resumes.clear();
    change(data.admits);
    assert.throws(() => analyze(data), /guest admission/);
  }
});

test('a resume requires its exact active turn on the same host thread', () => {
  for (const change of [
    r => {delete r.turn;}, r => {r.turn = 14;}, r => {r.turn = 98;},
    r => {r.pid++;}, r => {r.tid++;}, r => {r.ts = NaN;}, r => {r.ts = 48000;}
  ]) {
    const data = capture();
    change(data.resumes.get(1));
    assert.throws(() => analyze(data), /guest admission/);
  }
  const data = capture();
  data.resumes.get(0).ts = 49000; // still in this guest field, but the next turn already began
  assert.throws(() => analyze(data), /guest admission/);
});
