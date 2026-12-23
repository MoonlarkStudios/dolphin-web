// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {options} from './endurance.mjs';
import {requestWorkerBoot} from './worker-boot.mjs';
import {audioCoverage} from './audio-schedule.mjs';
import {PREFILL, SHORTAGE} from './audio-delivery/ring.js';
import {armClock, renderedFrame} from './audio-delivery/render-clock.js';
import {deliveryReport} from './audio-delivery/report.js';

const env = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'scene', ENDURANCE_BUNDLE:'package',
  ENDURANCE_AUDIO_TRACE:'early'};

test('delivery arms require one passive window without a concurrent compiler experiment', () => {
  assert.equal(options(env).audioDelivery, undefined);
  for (const value of ['control','worklet']) {
    const trial = {...env, ENDURANCE_AUDIO_DELIVERY:value};
    for (const trace of ['early','passive'])
      assert.equal(options({...trial, ENDURANCE_AUDIO_TRACE:trace}).audioDelivery, value);
    for (const other of [{ENDURANCE_AUDIO_TRACE:undefined}, {ENDURANCE_AUDIO_TRACE:'fields'},
      {ENDURANCE_TRANSLATION_PACING:'1'}, {ENDURANCE_AUDIO_TRACE:'passive', ENDURANCE_FUNCTION_BYTES:'0'},
      {ENDURANCE_AUDIO_TRACE:'passive', ENDURANCE_SEGMENT_SECONDS:'30'}])
      assert.throws(() => options({...trial, ...other}), /Audio delivery/);
  }
  assert.throws(() => options({...env, ENDURANCE_AUDIO_DELIVERY:'1'}), /ENDURANCE_AUDIO_DELIVERY/);
});

test('both delivery arms change just the output rate before boot and preserve an ordinary config', async () => {
  async function boot(audio48k, initial) {
    const window = {};
    let cfg = initial;
    const FS = {readFile:() => cfg, writeFile:(_, value) => { cfg = value; }};
    runInNewContext('(' + requestWorkerBoot + ')({audio48k})', {window, audio48k});
    window.EJS_dolphinWebGPU = {worker:true, direct:true, start:() => cfg};
    return window.EJS_dolphinWebGPU.start({Module:{FS}});
  }
  const cfg = 'audio_latency = 64';
  assert.equal(await boot(false, cfg), cfg);
  assert.equal(await boot(true, cfg), cfg + '\naudio_out_rate = 48000\n');
  await assert.rejects(boot(true, '  audio_out_rate=44100'), /existing output rate/);
});

function fixture(seconds = 5) {
  const live = {records:[]}, raw = {records:[],counts:{}}, buffered = {records:[],counts:{}};
  const production = [];
  const fifo = () => ({published:0, fresh:0, dropped:0, withheld:0, allowed:0});
  const ack = 1;
  for (let i = -1; i * 128 <= seconds * 48000; ++i) {
    const row = {frame:48000 + i * 128, frames:128, signal:false, played:0, epoch:1, flags:SHORTAGE, depth:0};
    live.records.push({...row});
    raw.records.push({...row});
    buffered.records.push({...row});
    production.push({epoch:i < 0 ? 0 : 1, stamp:0, credits:2, pulls:0, handedOff:0,
      worker:18, ticks:0, guest:0, guarded:false, dma:fifo(), stream:fifo()});
  }
  return {start:0.875, ack, seconds, live, measurements:[raw,buffered], production, packets:[], intervals:[]};
}

function checkPartitions({execution, framesByStage}) {
  assert.deepEqual(Object.keys(execution), Object.keys(framesByStage));
  for (const [group, totals] of Object.entries(execution)) {
    for (const stage of ['waitSlot', 'outside']) {
      const frames = Object.values(totals[stage]).reduce((sum, n) => sum + n, 0);
      assert.equal(frames, framesByStage[group][stage], group + '.' + stage);
    }
  }
}

test('full-slot observations distinguish phase residence from progress in the same phase', () => {
  const data = fixture();
  const names = ['outside', 'timing', 'dispatch', 'region', 'block',
    'compile', 'install', 'idle', 'gpuWait', 'throttle'];
  for (const [i, sample] of data.production.slice(1, 22).entries()) {
    sample.stamp = 17;
    const phase = Math.min(i >> 1, 9);
    sample.guest = i === 20 ? 9 : ((phase + 1) << 4) | phase;
  }
  Object.assign(data.measurements[0].records[1], {played:32, flags:SHORTAGE});
  const result = deliveryReport(data, audioCoverage).firstFive;
  checkPartitions(result);
  const {all, shortage} = result.execution;
  for (const name of names) assert.equal(all.waitSlot[name], 128);
  assert.equal(all.waitSlot.progress, 10 * 128);
  assert.equal(shortage.waitSlot.outside, 96);
});

test('worker posts, mainloop backlog and return require a stable stamp and tick count', () => {
  const data = fixture();
  for (const s of data.production) s.worker = null;
  const observations = [
    [17, 0, 'admissionEmpty'], [17, 2, 'admissionPosted'],
    [34, 0, 'sleepEmpty'], [34, 1, 'sleepPosted'],
    [51, 1, 'loopRun'], [51, 2, 'loopBacklog'], [68, 1, 'returning']
  ];
  for (const [i, [worker, ticks]] of observations.entries()) {
    for (const sample of data.production.slice(2*i + 1, 2*i + 3)) Object.assign(sample, {worker, ticks});
  }
  // Changed serial with an unchanged label, then inconsistent and terminal states.
  for (const [i, [worker, ticks]] of [[84,1], [99,0], [99,0], [117,-2], [117,-2]].entries())
    Object.assign(data.production[15+i], {worker, ticks});
  const result = deliveryReport(data, audioCoverage).firstFive;
  checkPartitions(result);
  const {outside} = result.execution.all;
  for (const [, , name] of observations) assert.equal(outside[name], 128);
  assert.equal(outside.unknown, 240000 - observations.length * 128);
});

test('execution splits a single quantum across adjacent dry bins and keeps ambiguous input separate', () => {
  const data = fixture();
  for (const s of data.production) s.stamp = 17;
  for (const s of data.production.slice(8)) s.dma.published = 1;
  data.production[38].guest = data.production[39].guest = 21;
  const first = deliveryReport(data, audioCoverage).firstFive;
  checkPartitions(first);
  assert.equal(first.execution.noPullWithInput.waitSlot.compile, 64);
  assert.equal(first.execution.noPullWithoutInput.waitSlot.compile, 64);
  for (const s of data.production.slice(39)) s.stream.dropped = 1;
  const crossing = deliveryReport(data, audioCoverage).firstFive;
  checkPartitions(crossing);
  assert.equal(crossing.execution.noPullBoundary.waitSlot.compile, 64);
});

test('restore totals include pre-ack activity while interval deltas exclude state labels', () => {
  const data = fixture(15);
  data.guarded = true;
  for (const s of data.production.slice(1)) {
    s.guarded = true;
    s.dma.withheld = 3;
    s.stream.allowed = 9;
  }
  data.production.at(-1).dma.withheld = 4;
  const {firstFive, firstFifteen} = deliveryReport(data, audioCoverage);
  checkPartitions(firstFive);
  checkPartitions(firstFifteen);
  assert.equal(firstFive.sinceRestore.dma.withheld, 3);
  assert.equal(firstFifteen.sinceRestore.dma.withheld, 4);
  assert.equal(firstFifteen.sinceRestore.stream.allowed, 9);
  assert.equal(firstFifteen.production.dma.withheld, 1);
  assert.equal(firstFifteen.production.stream.allowed, 0);
  for (const name of ['epoch', 'guarded', 'worker', 'guest', 'ticks', 'stamp', 'credits'])
    assert.ok(!(name in firstFifteen.production));
});

test('reject malformed samples and unexpected modes through the closing bracket', () => {
  for (const change of [
    d => d.guarded = true, d => d.guarded = 0,
    d => d.production[3].guarded = true, d => d.production.at(-1).guarded = true,
    d => d.production.at(-1).epoch = 2, d => d.production.pop(),
    d => d.production[1].guest = 10, d => d.production[2].worker = 6,
    d => d.production[3].dma.withheld = 1, d => d.production[3].ticks = 3, d => delete d.production[4].dma.allowed
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
  }
});

test('equal audio clocks separate prefill, missing samples, and signal in either path', () => {
  const data = fixture();
  const [now, later] = data.measurements;
  Object.assign(now.records[1], {played:128, flags:0, signal:true});
  Object.assign(now.records[2], {played:64, flags:SHORTAGE});
  Object.assign(later.records[1], {flags:PREFILL});
  data.live.records[3].signal = true;
  data.packets = [0.9, 1, 6];
  const {firstFive:w,ackMs} = deliveryReport(data, audioCoverage);
  assert.equal(ackMs, 125);
  assert.equal(w.packets, 1);
  assert.equal(w.scheduleGapMs, 5000);
  assert.equal(w.immediate.uncoveredMs, 4996);
  assert.equal(w.immediate.worstGapMs, 4996);
  assert.equal(w.immediate.shadowOnlyMs, 2.67);
  assert.equal(w.immediate.liveOnlyMs, 2.67);
  assert.equal(w.immediate.firstSignalMs, 0);
  assert.equal(w.live.firstSignalMs, 5.33);
  assert.equal(w.buffered.prefillMs, 2.67);
  assert.equal(w.buffered.shortageMs, 4997.33);
  assert.equal(w.buffered.firstSignalMs, null);
  assert.equal(w.bins.dry, 49);
});

test('dry bins distinguish incoming guest samples from field handoff and queue service', () => {
  const data = fixture(15);
  // An arrival with no guest pull. Distinguish between the two input clocks.
  for (const s of data.production.slice(8)) s.dma.published = 1;
  const full = deliveryReport(data, audioCoverage).firstFifteen;
  assert.equal(full.production.dma.published, 1);
  assert.deepEqual(full.bins, {total:150, dry:150, bracketed:150, noHandoff:150, noPull:150,
    noFresh:150, noDma:149, noStream:150, noInput:149});
  // Full FIFO drops are still evidence of an active producer.
  for (const s of data.production.slice(50)) s.stream.dropped = 1;
  assert.equal(deliveryReport(data, audioCoverage).firstFive.bins.noInput, 48);
  // A signal in a quantum spanning two bins excludes both from the dry total.
  data.live.records[38].signal = true;
  assert.equal(deliveryReport(data, audioCoverage).firstFive.bins.dry, 48);
});

test('straddling activity and an unbracketed tail cannot prove producer starvation', () => {
  const data = fixture();
  for (const s of data.production.slice(39)) s.pulls = 1;
  data.live.records.pop();
  const {bins} = deliveryReport(data, audioCoverage).firstFive;
  assert.equal(bins.dry, 50);
  assert.equal(bins.bracketed, 49);
  assert.equal(bins.noPull, 47);
});

test('only one unchanged transition serial can establish stage residence', () => {
  const data = fixture();
  data.production[1].stamp = 17; // waitSlot
  data.production[2].stamp = 17;
  data.production[3].stamp = 33; // same label after progress
  data.production[4].stamp = null;
  data.production[5].stamp = 54; // present
  data.production[6].stamp = 54;
  Object.assign(data.measurements[0].records[1], {played:32, flags:SHORTAGE});
  const {all, shortage} = deliveryReport(data, audioCoverage).firstFive.framesByStage;
  assert.equal(all.waitSlot, 128);
  assert.equal(all.present, 128);
  assert.equal(all.unknown, 4 * 128);
  assert.equal(all.outside, 240000 - 6 * 128);
  assert.equal(shortage.waitSlot, 96);
  assert.equal(shortage.unknown, all.unknown);
  assert.equal(Object.values(shortage).reduce((a,b) => a+b), 240000 - 32);
});

test('a freed field slot is distinct from waiting behind two outstanding fields', () => {
  const data = fixture();
  for (const sample of data.production.slice(1)) sample.stamp = 17;
  for (const sample of data.production.slice(4)) sample.credits = 1;
  for (const sample of data.production.slice(9)) sample.credits = 0;
  const {all} = deliveryReport(data, audioCoverage).firstFive.framesByStage;
  assert.equal(all.waitSlot, 2 * 128);
  assert.equal(all.unknown, 128);
  assert.equal(all.slotOpen, 240000 - 3 * 128);
  data.production[10].credits = 2;
  assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
});

test('dry no-pull frames are split at bin boundaries by input activity', () => {
  const data = fixture();
  for (const sample of data.production.slice(1)) sample.stamp = 18; // padsProxy
  for (const sample of data.production.slice(8)) sample.dma.published = 1;
  for (const sample of data.production.slice(90)) sample.pulls = 1;
  data.live.records.pop(); // no final observation to close the last bin
  const {bins, framesByStage:f} = deliveryReport(data, audioCoverage).firstFive;
  assert.equal(bins.noPull, 48);
  assert.equal(f.noPullWithInput.padsProxy, 4800);
  assert.equal(f.noPullWithoutInput.padsProxy, 47 * 4800);
  assert.equal(f.all.unknown, 128);
  assert.equal(f.shortage.unknown, 128);
});

test('a single publication across a bin edge cannot count as two confirmed inputs', () => {
  const data = fixture();
  // The first boundary falls halfway between the samples at 4736 and 4864.
  for (const sample of data.production.slice(39)) sample.dma.published = 1;
  for (const sample of data.production.slice(80)) sample.stream.dropped = 1;
  const {framesByStage:f} = deliveryReport(data, audioCoverage).firstFive;
  assert.equal(f.noPullBoundary.outside, 2 * 4800);
  assert.equal(f.noPullWithInput.outside, 4800);
  assert.equal(f.noPullWithoutInput.outside, 47 * 4800);
});

test('the render ramp encodes time independently at both ends of a quantum', () => {
  const calls = [];
  const param = {setValueAtTime:(...args) => calls.push(args), linearRampToValueAtTime:(...args) => calls.push(args)};
  armClock({sampleRate:48000, currentTime:1}, [{parameters:new Map([['renderFrame', param]])}]);
  assert.equal(calls[0][0], 48000 + 128 * 8);
  for (const [index, time] of calls) assert.equal(time, index / 48000);
  assert.equal(renderedFrame({renderFrame:[-1]}, 128), -1);
  const renderFrame = Float32Array.from({length:128}, (_, i) => 48000 + i);
  assert.equal(renderedFrame({renderFrame}, 128), 48000);
  renderFrame[61] = 48060;
  assert.throws(() => renderedFrame({renderFrame}, 128), /sample clock/);
  renderFrame[61] = 48061;
  renderFrame[127] = 48126;
  assert.throws(() => renderedFrame({renderFrame}, 128), /sample clock/);
  assert.throws(() => renderedFrame({renderFrame:[100]}, 128), /sample clock/);
});

test('a held global needs three independent matching ramps and confirmed clock recovery', () => {
  const data = fixture();
  const logs = [data.live, ...data.measurements];
  data.live.records[2].reportedFrame = 48000;
  assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
  for (const log of logs) log.records[2].reportedFrame = 48000;
  assert.equal(deliveryReport(data, audioCoverage).firstFive.heldGlobals, 1);
  for (const log of logs) log.records[3].reportedFrame = 48000;
  const repeated = deliveryReport(data, audioCoverage).firstFive;
  assert.equal(repeated.globalClockContinuous, false);
  assert.equal(repeated.heldGlobals, 2);
  assert.equal(repeated.longestHold, 2);
  // A constant lag is not a held global. This would require inferring
  // the actual render time, even though the three processors agree.
  for (const log of logs) log.records[3].reportedFrame = 48128;
  assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
  for (const log of logs) {
    log.records[3].reportedFrame = 48000;
    log.records[3].frame = 48128;
  }
  assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
});

test('an optional outer sample cannot prove inactivity unless all three clocks agree', () => {
  for (const change of [
    data => data.live.records.at(-1).reportedFrame = 287872,
    data => data.measurements[0].records.pop(),
    data => data.measurements[1].records.at(-1).frames = 64
  ]) {
    const data = fixture();
    change(data);
    assert.equal(deliveryReport(data, audioCoverage).firstFive.bins.bracketed, 49);
  }
});

test('a repeated callback exposes both render timestamps and invalidates the trace', () => {
  const data = fixture();
  data.live.records[2].frame = 48000;
  assert.throws(() => deliveryReport(data, audioCoverage), /Expected frame 48128, received 48000/);
});

test('incomplete, mismatched and stale timelines fail closed', () => {
  for (const change of [
    data => data.live.records.splice(10, 1),
    data => data.measurements[0].overflow = true,
    data => data.measurements[0].records[2].frame -= 128,
    data => data.measurements[1].records.splice(-2),
    data => data.measurements[1].records[4].epoch = 0,
    data => data.production[1] = null,
    data => data.production[8].epoch = 2,
    data => data.production[1].pulls = 1
  ]) {
    const data = fixture();
    change(data);
    assert.throws(() => deliveryReport(data, audioCoverage), /delivery-records/);
  }
});
