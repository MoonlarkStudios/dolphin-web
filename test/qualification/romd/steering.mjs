// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic only. The two sequences share their first 16 s of steering.
// Keep the full trace in observer time, never with wall clocks or key codes.
import {setTimeout as wait} from 'node:timers/promises';

const clock = {now:() => performance.now(),wait};

export function steeringPlan() {
  return ['standard','delayed','delayed','standard'];
}

// Serialize into the player at document start. Earlier capture listeners
// may swallow keys. Ignore every event outside the explicit armed interval.
export function installSteering({origin} = {}, view = window) {
  if ((origin !== undefined && view.location.origin !== origin) || view.dolphinSteering) return;
  const now = () => view.performance.now();
  const focused = () => !view.document.hidden && view.document.hasFocus();
  const down = [], up = [];
  let start, armed, uncertaintyMs, invalid = false;
  function receive(event) {
    if (armed === undefined || invalid || !event.isTrusted || event.repeat ||
        (event.keyCode !== 72 && event.keyCode !== 70)) return;
    const delivery = now();
    const count = down.length+up.length;
    const press = count%2 === 0;
    const expected = count%4 < 2 ? 72 : 70;
    if (!focused() || count >= 20 || event.type !== (press ? 'keydown' : 'keyup') ||
        event.keyCode !== expected || !Number.isFinite(event.timeStamp) ||
        event.timeStamp < armed || event.timeStamp > delivery+1) {
      invalid = true;
      return;
    }
    (press ? down : up).push({eventMs:event.timeStamp-start,deliveryMs:delivery-start});
  }
  function dispose() {
    armed = undefined;
    for (const type of ['keydown','keyup']) view.removeEventListener(type,receive,true);
    view.removeEventListener('pagehide',dispose);
    delete view.dolphinSteering;
  }
  for (const type of ['keydown','keyup']) view.addEventListener(type,receive,{capture:true,passive:true});
  view.addEventListener('pagehide',dispose);
  view.dolphinSteering = {
    arm() {
      if (armed !== undefined || !focused()) throw Error('Steering unavailable');
      // sample() takes its timestamp inside this bracket. No guest fence.
      const before = now();
      const {elapsedMs} = view.dolphinQualification.sample();
      const after = now();
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw Error('Invalid observer clock');
      start = (before+after)/2-elapsedMs;
      uncertaintyMs = (after-before)/2;
      armed = after;
      return {anchorMs:armed-start,uncertaintyMs};
    },
    finish() {
      const valid = armed !== undefined && !invalid && focused() && down.length === 10 &&
        up.length === 10 && uncertaintyMs <= 10;
      dispose();
      return {valid,down,up,uncertaintyMs};
    }
  };
}

// Bracket a single iframe sample with driver timestamps. Offset is private
// to the driver. Report only relative offsets and uncertainty half-widths.
export async function armSteering(frame, time = clock) {
  const before = time.now();
  const {anchorMs,uncertaintyMs} = await frame.evaluate(() => window.dolphinSteering.arm());
  const after = time.now();
  return {offsetMs:anchorMs-(before+after)/2,uncertaintyMs:uncertaintyMs+(after-before)/2};
}

// Switch initiation is key-up of the previous direction. A slow reply can
// postpone key-down of its successor. Record both to disambiguate that case.
export async function driveSteering(page, ms, condition, alignment, time = clock) {
  if (ms !== 20000 || !['standard','delayed'].includes(condition))
    throw Error('Invalid steering trial');
  const scheduledMs = [0,2000,4000,6000,8000,10000,12000,14000,16000,
    condition === 'standard' ? 18000 : 19300];
  const downMs = [], upMs = [];
  const start = time.now();
  let held;
  try {
    await page.keyboard.down('z');
    for (let i = 0; i < scheduledMs.length && time.now() < start+ms; ++i) {
      held = i%2 ? 'f' : 'h';
      downMs.push(time.now()-start);
      await page.keyboard.down(held);
      // Absolute deadlines keep Playwright overhead from accumulating.
      const end = start+(scheduledMs[i+1] ?? ms);
      while (time.now() < end) await time.wait(Math.max(1,Math.ceil(end-time.now())));
      upMs.push(time.now()-start);
      await page.keyboard.up(held);
      held = undefined;
    }
  } finally {
    try { if (held) await page.keyboard.up(held); }
    finally { await page.keyboard.up('z'); }
  }
  const startedMs = downMs.map((at,i) => i ? upMs[i-1] : at);
  const lateMs = startedMs.map((at,i) => at-scheduledMs[i]);
  const late = startedMs.length !== scheduledMs.length || lateMs.some(interval => interval > 100);
  const uncertaintyMs = alignment?.uncertaintyMs ?? null;
  const startOffsetMs = alignment ? start+alignment.offsetMs : null;
  const aligned = Number.isFinite(startOffsetMs) && Number.isFinite(uncertaintyMs) &&
    uncertaintyMs >= 0 && uncertaintyMs <= 25;
  return {condition,scheduledMs,startedMs,lateMs,late,downMs,upMs,startOffsetMs,uncertaintyMs,aligned};
}
