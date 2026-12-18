import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {browserDelta, gpuBudgets, installProfile, observeStandalone, setGpuBudget} from './profile.mjs';
import {measureCanvas} from './measure-canvas.mjs';
import {beginReplayBudget, installReplayBudget} from './replay-budget.mjs';

test('the guest replay experiment reads the active worker budget and monotonic counter deltas', async () => {
  const assets = new Map();
  installReplayBudget(assets, () => 'let wgpuReplayBudgetMs = 0;');
  const [[path, asset]] = assets;
  const stats = {replayBudgetYieldCount:2, replayBudgetDeadlineReachedCount:4, replayBudgetAtomicOverrunCount:1};
  const realm = {webGpuCausalStats:stats};
  runInNewContext(asset.body, realm);
  const worker = {url:() => 'http://localhost' + path, evaluate:() => realm.readReplayBudget()};
  const page = {workers:() => [worker]};
  const end = await beginReplayBudget(page);
  stats.replayBudgetYieldCount += 3;
  assert.deepEqual(await end(), {budgetMs:4, yields:3, deadlines:0, overruns:0});
  stats.replayBudgetAtomicOverrunCount = 0;
  await assert.rejects(end, /Invalid replay counter/);
  await assert.rejects(beginReplayBudget({workers:() => []}), /one WebGPU replay worker/);
});

const baseline = {
  times:{Timestamp:20, TaskDuration:6, ThreadTime:4},
  processInfo:[{type:'renderer', id:5, cpuTime:10}, {type:'GPU', id:6, cpuTime:3},
    {type:'renderer', id:7, cpuTime:4}]
};
const next = {
  times:{Timestamp:30, TaskDuration:12, ThreadTime:9},
  processInfo:[{type:'renderer', id:7, cpuTime:8}, {type:'renderer', id:5, cpuTime:20},
    {type:'GPU', id:6, cpuTime:4}]
};

test('idle controls preserve zero and negative GPU budgets across the browser boundary', () => {
  const values = [];
  const window = {EJS_emulator:{Module:{_DolphinWeb_SetGpuSpinBudget:value => values.push(value)}}};
  for (const name of ['gpu-spin', 'gpu-sleep', 'gpu-default']) {
    runInNewContext('(' + setGpuBudget + ')(budget)', {window, budget:gpuBudgets.get(name)});
  }
  assert.deepEqual(values, [200, 0, -1]);
});

test('profile pairs processes across snapshots and keeps concurrent CPU times separate', () => {
  assert.deepEqual(browserDelta(baseline, next),
    {seconds:10, mainTask:6, mainCpu:5, rendererCpu:14, gpuProcessCpu:1});
});

test('profile rejects incomplete counters and process churn', () => {
  for (const edit of [
    x => { delete x.times.ThreadTime; },
    x => { x.times.Timestamp = 20; },
    x => { x.processInfo[0].id++; },
    x => { x.processInfo.pop(); }
  ]) {
    const invalid = structuredClone(next);
    edit(invalid);
    assert.throws(() => browserDelta(baseline, invalid));
  }
});

function standaloneFrame(control) {
  const frame = {
    Worker:class extends EventTarget { postMessage() {} },
    location:new URL('http://localhost/player/frame.html?video=wgpu'),
    history:{replaceState(_, __, url) { frame.location = url; }}, URL
  };
  frame.window = frame;
  runInNewContext('(' + observeStandalone + ')(control)', {...frame, control});
  return frame;
}

test('unlimited playback keeps the requested renderer and checks worker speed', () => {
  const frame = standaloneFrame('unlimited');
  assert.equal(frame.location.search, '?video=wgpu&speed=unlimited&synconidle=1');
  const worker = new frame.Worker();
  const load = (emulationSpeed, syncOnSkipIdle = true) =>
    worker.postMessage({type:'load', payload:{jitOffThread:true, emulationSpeed, syncOnSkipIdle}});
  assert.throws(() => load(1), /speed limit/);
  assert.throws(() => load(0, false), /GPU synchronization/);
  load(0);
});

test('opt-in display samples retain drop counters without changing the control', () => {
  for (const display of [false, true]) {
    const control = 'sync-idle';
    const frame = standaloneFrame(display ? {control, display} : control);
    assert.equal(frame.location.search, '?video=wgpu&synconidle=1');
    const worker = new frame.Worker();
    for (const data of [{type:'ready', direct:true}, {type:'presented', kind:'new', at:123, dropped:42}])
      worker.dispatchEvent(new MessageEvent('message', {data}));
    assert.equal(frame.swaps[0].dropped, display ? 42 : undefined);
    assert.equal(frame.directStats.dropped, 42);
  }
});

test('the sync-only control keeps the speed cap', () => {
  const frame = standaloneFrame('sync-idle');
  assert.equal(frame.location.search, '?video=wgpu&synconidle=1');
  const worker = new frame.Worker();
  const load = emulationSpeed => worker.postMessage({type:'load',
    payload:{jitOffThread:true, emulationSpeed, syncOnSkipIdle:true}});
  assert.throws(() => load(0), /speed limit/);
  load(1);
});

test('standalone probe checks the requested compiler mode and counts through a JIT wrap', () => {
  const frame = standaloneFrame('inline-jit');
  assert.equal(frame.location.search, '?video=wgpu&jitoffthread=0');
  const worker = new frame.Worker();
  const load = jitOffThread => worker.postMessage({type:'load', payload:{jitOffThread}});
  assert.throws(() => load(true), /JIT settings/);
  load(false);
  const reply = (ppcWasmBlockRunCount, presentationLifetimeFrameCount) =>
    worker.dispatchEvent(new MessageEvent('message', {data:{ppcWasmBlockRunCount, presentationLifetimeFrameCount}}));
  reply(0xfffffff0, 30);
  let now = 0, pulse;
  const scene = {stick() { now += 1; }};
  runInNewContext('(' + installProfile + ')()', {
    window:{scene}, document:{querySelector:() => ({contentWindow:frame})}, performance:{now:() => now},
    requestAnimationFrame(fn) { pulse = fn; }, cancelAnimationFrame() {}
  });
  const probe = scene.startProfile();
  pulse();
  now = 30;
  pulse();
  reply(10, 32);
  probe.stick(0);
  reply(20, 33);
  assert.deepEqual({...probe.stop()}, {
    animationCallbacks:2, animationGapP95Ms:30, animationGapsOver25Ms:1,
    inputMs:1, blocks:36, presentations:3, jitOffThread:false
  });
});

test('the pre-armed worker consumes its own profile once and still fences the final snapshot', () => {
  const calls = [];
  const core = {
    _DolphinWeb_Profile(begin) { calls.push(begin); return begin || '{"calls":1}'; },
    UTF8ToString:value => value
  };
  const scene = {armedProfile:core};
  let pulse;
  const install = mode => runInNewContext('(' + installProfile + ')(mode)', {
    mode, window:{scene, EJS_emulator:{Module:core}}, document:{querySelector:() => null},
    performance:{now:() => 0}, requestAnimationFrame(fn) { pulse = fn; }, cancelAnimationFrame() {}
  });
  install('stability');
  assert.throws(() => scene.startProfile(), /Unexpected worker/);
  install('guest');
  scene.armedProfile = {};
  assert.throws(() => scene.startProfile(), /Unexpected worker/);
  scene.armedProfile = core;
  const probe = scene.startProfile();
  assert.deepEqual(calls, []);
  pulse();
  pulse();
  const report = probe.stop();
  assert.equal(report.nativeProfileBeforeLoad, true);
  assert.equal(report.run.calls, 1);
  assert.deepEqual(calls, [0]);
  assert.equal(scene.armedProfile, undefined);
});

test('live guest and stability profiles never sample the unsynchronized block counter', () => {
  for (const mode of ['guest', 'stability']) {
    const core = {
      _GetPpcWasmBlockRunCount() { throw Error('live CPU counter'); },
      _DolphinWeb_Profile:begin => begin || '{"calls":1}', UTF8ToString:value => value
    };
    const scene = {stick() {}};
    let pulse;
    runInNewContext('(' + installProfile + ')(mode)', {
      mode, window:{scene, EJS_emulator:{Module:core}}, document:{querySelector:() => null},
      performance:{now:() => 0}, requestAnimationFrame(fn) { pulse = fn; }, cancelAnimationFrame() {}
    });
    const probe = scene.startProfile();
    pulse();
    pulse();
    probe.stick(0);
    assert.equal('blocks' in probe.stop(), false);
  }
});

test('no-capture control retains timed inputs and guest progress checks, omitting image metrics', async () => {
  let now = 0;
  const moves = [];
  const scene = {
    canvas:{}, ticks:() => now, stick:x => moves.push(x), audioRunning:() => true,
    startProfile:() => ({stick:scene.stick, stop:() => ({blocks:4})})
  };
  const run = () => runInNewContext('(' + measureCanvas + ')({seconds:4,clockHz:1000,captureVideo:false})', {
    window:{scene}, document:{createElement:() => ({})}, performance:{now:() => now},
    OffscreenCanvas:class { getContext() {} }, setTimeout(fn, ms) { now += ms; fn(); }
  });
  const result = await run();
  assert.equal(result.speedPercent, 100);
  assert.equal(result.profile.captureVideo, false);
  assert.equal('changedHz' in result, false);
  assert.deepEqual(moves, [1, -1, 1, 0, 0]);
  scene.ticks = () => 0;
  await assert.rejects(run(), /No gameplay progress/);
});
