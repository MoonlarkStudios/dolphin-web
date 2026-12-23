// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {audioCoverage} from '../audio-schedule.mjs';
import {frameCoverage} from '../presentation.mjs';
import {beginPacing,pacingExposure,pacingSource,verifyPacingSample} from './pacing.mjs';

test('both pacing arms use identical observation and retain scratch shutdown',() => {
  const read = name => readFileSync(new URL('../../emulatorjs/'+name,import.meta.url),'utf8');
  const host = read('gpu.js'), mounted = read('mounted-regions.js');
  const patch = (name,source) => {
    assert.throws(() => pacingSource(name,source));
    assert.throws(() => pacingSource(name,'',false));
    assert.throws(() => pacingSource(name,source+source,true));
    return [false,true].map(enabled => pacingSource(name,source,enabled));
  };
  const [a,b] = patch('host.js',host);
  assert.equal(a,b);
  assert.match(a,/stats.appliedEpoch = data.epoch; if \(data.epoch === 1\) window.captureResume\(\);\s+notifyReset/);
  const [off,on] = patch('mounted-regions.js',mounted);
  assert.equal(off.replace('core.dolphinPaceTranslation = false;\n  ',''),mounted);
  assert.equal(on.replace('core.dolphinPaceTranslation = true;\n  ',''),mounted);
});

test('distinguish zero pacing exposure from malformed or missing diagnostics',() => {
  const metrics = {pauses:2,waitedMs:24};
  assert.deepEqual(pacingExposure(true,{requested:true,metrics:{...metrics,ignored:'other'}}),
    {enabled:true,...metrics,exposed:true});
  assert.deepEqual(pacingExposure(false,{requested:false}),{enabled:false,pauses:0,waitedMs:0,exposed:false});
  for (const pauses of [0,1]) assert.equal(pacingExposure(true,
    {requested:true,metrics:{pauses,waitedMs:0}}).exposed,false);
  for (const enabled of [false,true]) {
    assert.throws(() => pacingExposure(enabled,{}));
    assert.throws(() => pacingExposure(enabled,{requested:!enabled,metrics}));
  }
  assert.throws(() => pacingExposure(false,{requested:false,metrics}));
  for (const invalid of [undefined,{},null,{...metrics,pauses:0},
    {...metrics,pauses:-1},{...metrics,waitedMs:NaN},{...metrics,waitedMs:1.1}])
    assert.throws(() => pacingExposure(true,{requested:true,metrics:invalid}));
});

function fixture(change = () => {}) {
  const origin = 1700000000000;
  const clock = Object.assign(new EventTarget(),{currentTime:10,state:'running'});
  const window = new EventTarget(), document = new EventTarget();
  const stats = {epoch:1,appliedEpoch:1,active:true,direct:true};
  const fields = [100,4100,5000,14500,15000,44000,45000,45100]
    .map(ms => ({at:origin+ms,ticks:ms*486000/2}));
  const intervals = [
    {at:9,end:14,queued:8,signal:true},
    {at:16,end:24,queued:15,signal:true},
    {at:25,end:54,queued:24,signal:true},
    {at:55,end:56,queued:54,signal:true}
  ];
  const state = {ms:0,stops:0,flushed:0};
  const presentation = {
    stats,
    observe(push) {
      state.push = push;
      return () => { delete state.push; };
    },
    async flush() {
      ++state.flushed;
      for (const at of [100,5000,15000,44000,45000]) state.push('new',origin+at);
    }
  };
  const core = {presentation,AL:{currentCtx:{audioCtx:clock}}};
  Object.assign(window,{
    EJS_emulator:{Module:core},
    scheduledAudio:() => intervals,
    enduranceCoverage:audioCoverage,
    pacingPictures:frameCoverage,
    beginTransitionVi(owner,options) {
      assert.equal(owner,core);
      assert.equal(options.resume,true);
      return {stop:() => ++state.stops,finish:() => ({fields})};
    }
  });
  const sample = {clock,window,document,stats,state,core,fields,intervals};
  change(sample);
  runInNewContext('('+beginPacing.toString()+')()',{
    window,document,performance:{timeOrigin:origin,now:() => state.ms},
    setTimeout(fn,ms) { state.timer = fn; state.timeout = ms; return 1; },
    clearTimeout() { delete state.timer; }
  });
  return {...sample,run(ms = 45100,audio = ms) {
    state.ms = ms;
    clock.currentTime = 10+audio/1000;
    return window.finishPacing();
  }};
}

test('wait for both clocks, clip exact windows and flush delayed messages before reporting',async () => {
  const {run,state,window} = fixture();
  assert.equal(run(44980,45000),false);
  assert.equal(run(45000,44990),false);
  assert.equal(state.flushed,0);
  const result = structuredClone(await run(45100,45080));
  assert.equal(result.wallMs,45100);
  assert.equal(result.audioMs,45080);
  assert.deepEqual(result.windows.map(w => [w.fromSeconds,w.toSeconds,w.fields,w.fresh,w.uncoveredMs]),
    [[0,5,2,1,1000],[5,15,2,1,2000],[15,45,2,2,1000]]);
  assert.deepEqual(result.total,{fromSeconds:0,toSeconds:45,fields:6,viSpanMs:43900,firstViMs:100,
    guestMs:21950,viSpeedPercent:50,fresh:4,firstFreshMs:100,longestFreshMs:29000,
    firstSignalMs:0,leadP05Ms:1000,leadP50Ms:1000,leadP95Ms:1000,
    nonSilent:3,uncoveredMs:4000,worstGapMs:2000});
  verifyPacingSample(result);
  for (const invalid of [false,undefined,{...result,wallMs:44999},{...result,total:undefined},
    {...result,windows:[]},{...result,total:{...result.total,fresh:5}},
    {...result,total:{...result.total,uncoveredMs:3999}}])
    assert.throws(() => verifyPacingSample(invalid));
  assert.equal(state.flushed,1);
  assert.equal(state.stops,1);
  assert.equal(window.finishPacing,undefined);
  assert.equal(state.timer,undefined);
  assert.equal(state.push,undefined);
});

test('silent scheduled buffers cover time before the first signal',async () => {
  const {windows,total} = await fixture(s => { s.intervals[0].signal = false; }).run();
  assert.equal(total.uncoveredMs,4000);
  assert.equal(total.firstSignalMs,6000);
  assert.equal(windows[0].firstSignalMs,null);
  assert.equal(windows[1].firstSignalMs,1000);
});

test('pacing refuses interrupted, inactive or empty observations and tears down hooks',async () => {
  for (const invalidate of [
    s => s.clock.dispatchEvent(new Event('statechange')),
    s => s.core.AL.currentCtx = {},
    s => s.document.dispatchEvent(new Event('visibilitychange')),
    s => ++s.stats.epoch,
    s => s.stats.active = false,
    s => s.intervals.length = 0,
    s => s.fields.length = 4,
    s => s.core.presentation.flush = () => {},
    s => s.core.presentation.flush = () => { throw Error('barrier'); },
    s => s.state.push('new',NaN)
  ]) {
    const s = fixture();
    invalidate(s);
    await assert.rejects(async () => s.run());
    assert.equal(s.state.push,undefined);
    assert.equal(s.state.stops,1);
    assert.equal(s.state.timer,undefined);
  }
  const drift = fixture();
  assert.throws(() => drift.run(45500,45000),/drift/);
  assert.equal(drift.state.stops,1);
});

test('pacing cannot block acknowledgement on incompatible hooks and cleans up on navigation or timeout',() => {
  const broken = fixture(s => { s.core.presentation.observe = undefined; });
  assert.throws(broken.window.finishPacing,/unavailable/);
  assert.equal(broken.state.stops,1);
  for (const end of [s => s.state.timer(),s => s.window.dispatchEvent(new Event('pagehide'))]) {
    const s = fixture();
    assert.equal(s.state.timeout,60000);
    end(s);
    assert.equal(s.window.finishPacing,undefined);
    assert.equal(s.state.push,undefined);
    assert.equal(s.state.stops,1);
  }
});
