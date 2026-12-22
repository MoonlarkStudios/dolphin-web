// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {armSteering,driveSteering,installSteering,steeringPlan} from './qualification/romd/steering.mjs';

const origin = 'https://player.invalid';

// Two synthetic clocks with a known observer epoch, independent of Node.
// Simulate 2 ms until DOM capture and 5 ms until each command resolves.
function fixture(mode) {
  let at = 10000;
  const listeners = new Map(), held = new Set();
  const clock = {
    now:() => at,
    wait(ms) {
      at += ms;
      if (mode === 'late' && at === 28008) at += 130;
      if (mode === 'overrun' && at === 26008) at += 5000;
    }
  };
  const view = {
    location:{origin},document:{hasFocus:() => true},performance:{now:() => at+20000},
    addEventListener:(name,fn) => listeners.set(name,fn),
    removeEventListener(name,fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    dolphinQualification:{sample() {
      const elapsedMs = at-9900;
      at += mode === 'slow' ? 60 : 2;
      return {elapsedMs};
    }}
  };
  installSteering({origin:'https://unrelated.invalid'},view);
  assert.equal(view.dolphinSteering,undefined);
  installSteering({origin},view);
  const frame = {
    evaluate() {
      at += 3;
      const result = view.dolphinSteering.arm();
      at += 3;
      return result;
    }
  };
  function event(type,key) {
    const pressed = type === 'keydown';
    if (pressed) held.add(key);
    else held.delete(key);
    if (mode === 'throw' && key === 'f' && pressed) throw Error('interrupted');
    const timeStamp = view.performance.now();
    at += 2;
    listeners.get(type)?.({type,timeStamp,isTrusted:mode !== 'untrusted',
      keyCode:key.toUpperCase().charCodeAt(0)});
    at += mode === 'slow-release' && !pressed && key === 'h' && at > 28000 ? 240 : 3;
  }
  const page = {keyboard:{down:key => event('keydown',key),up:key => event('keyup',key)}};
  return {frame,clock,page,view,listeners,held};
}

async function trial(condition,mode) {
  const {clock,page,frame,view,listeners,held} = fixture(mode);
  // Even a trusted event is ignored before the explicit arm.
  listeners.get('keydown')({type:'keydown',isTrusted:true,keyCode:70});
  const alignment = await armSteering(frame,clock);
  listeners.get('keydown')({type:'keydown',isTrusted:true,repeat:true,keyCode:70});
  const timing = await driveSteering(page,20000,condition,alignment,clock);
  if (mode === 'extra') listeners.get('keydown')({type:'keydown',isTrusted:true,keyCode:72,
    timeStamp:view.performance.now()});
  const events = view.dolphinSteering.finish();
  assert.equal(listeners.size,0);
  assert.equal(view.dolphinSteering,undefined);
  assert.equal(held.size,0);
  assert.doesNotMatch(JSON.stringify({events,timing}),/key|location|origin|timeStamp/);
  return {events,timing};
}

test('balanced 20 s schedule moves just the ninth switch, with bounded observer alignment',async () => {
  assert.deepEqual(steeringPlan(),['standard','delayed','delayed','standard']);
  for (const condition of ['standard','delayed']) {
    const {timing,events} = await trial(condition);
    const last = condition === 'standard' ? 18000 : 19300;
    assert.deepEqual(timing.scheduledMs,[0,2000,4000,6000,8000,10000,12000,14000,16000,last]);
    assert.deepEqual(timing.upMs,[...timing.scheduledMs.slice(1),20000]);
    assert.deepEqual(timing.startedMs,[5,...timing.scheduledMs.slice(1)]);
    assert.ok(events.valid && timing.aligned && !timing.late);
    assert.equal(events.uncertaintyMs,1);
    assert.equal(timing.uncertaintyMs,5);
    assert.ok(Math.abs(108-timing.startOffsetMs) <= timing.uncertaintyMs);
    for (const [commands,received] of [[timing.downMs,events.down],[timing.upMs,events.up]]) {
      assert.equal(received.length,10);
      for (const [i,{eventMs,deliveryMs}] of received.entries()) {
        assert.ok(Math.abs(eventMs-commands[i]-108) <= events.uncertaintyMs);
        assert.equal(deliveryMs-eventMs,2);
      }
    }
  }
});

test('late switching is distinct from an on-time release followed by a stalled reply',async () => {
  const late = await trial('standard','late');
  assert.ok(late.timing.late);
  assert.equal(late.timing.lateMs[9],130);
  const stalled = await trial('standard','slow-release');
  assert.ok(!stalled.timing.late);
  assert.equal(stalled.timing.downMs[9]-stalled.timing.startedMs[9],242);
  const incomplete = await trial('standard','overrun');
  assert.ok(incomplete.timing.late && !incomplete.events.valid);
});

test('untrusted, imprecise or excess observations cannot qualify',async () => {
  const untrusted = await trial('standard','untrusted');
  assert.ok(!untrusted.events.valid && !untrusted.events.down.length && !untrusted.events.up.length);
  const slow = await trial('delayed','slow');
  assert.ok(!slow.events.valid && !slow.timing.aligned);
  const extra = await trial('delayed','extra');
  assert.ok(!extra.events.valid && extra.events.down.length === 10 && extra.events.up.length === 10);
});

test('invalid conditions never press keys and rejected key-down still releases held keys',async () => {
  const {page,clock,held} = fixture('throw');
  await assert.rejects(driveSteering(page,19000,'standard',null,clock),/Invalid steering/);
  await assert.rejects(driveSteering(page,20000,'other',null,clock),/Invalid steering/);
  assert.equal(clock.now(),10000);
  await assert.rejects(driveSteering(page,20000,'standard',null,clock),/interrupted/);
  assert.equal(held.size,0);
});
