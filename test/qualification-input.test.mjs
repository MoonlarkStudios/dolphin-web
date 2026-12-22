// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {installInputProbe,verifyInput} from './qualification/romd/input.mjs';

const origin = 'https://player.invalid';

// Synthetic iframe and SI snapshots. Never launch Chromium or load a game.
async function probe(mode) {
  const held = new Set(), listeners = new Map(), stats = {active:true,epoch:0,appliedEpoch:0};
  let now = 0, reads = 0, disposed = false, keys = 0;
  const core = {
    presentation:{stats},
    _DolphinWeb_SyncField() { now += 3; return mode !== 'fence'; },
    _GetVideoStats:() => 1,
    UTF8ToString() {
      ++reads;
      if (mode === 'malformed') return 'private';
      const a = held.has('z') || mode === 'pressed' || (mode === 'sticky' && keys === 6);
      const right = held.has('h') ? 1 : held.has('f') ? -1 : 0;
      const x = 128 + (mode === 'reverse' ? -101 : 101)*right;
      const poll = mode === 'stale' ? 1 : reads;
      const generation = mode === 'frozen' ? 1 : reads;
      return 'private pad polls:'+poll+' updates:21 input:81 gen:'+generation+
        ' buttons:'+(a ? '100' : '0')+' stick:'+x+',128 fastsw:0';
    }
  };
  if (mode === 'unsupported') delete core._GetVideoStats;
  const view = {
    EJS_emulator:{started:true,paused:false,Module:core},
    location:{origin},document:{hasFocus:() => mode !== 'unfocused'},
    addEventListener:(name,fn) => listeners.set(name,fn),
    removeEventListener(name,fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    performance:{now:() => now},
    setTimeout(fn,ms) { now += ms; fn(); }
  };
  installInputProbe({origin:mode === 'wrong-origin' ? 'https://consumer.invalid' : origin},view);
  const frame = {
    frameElement:() => ({focus() {},dispose() {}}),
    evaluateHandle:(fn,arg) => ({...fn(arg,view),dispose() { disposed = true; }}),
    evaluate:(fn,arg) => fn(arg)
  };
  function event(type,key) {
    ++keys;
    if (type === 'keydown') held.add(key);
    else held.delete(key);
    if (mode === 'throw' && keys === 2) throw Error('private');
    if (mode === 'reset' && keys === 2) ++stats.epoch;
    // Window capture runs even when propagation stops before the player element.
    listeners.get(type)?.({type,keyCode:key.toUpperCase().charCodeAt(0),isTrusted:mode !== 'untrusted'});
    now += 5;
  }
  const page = {keyboard:{down:key => event('keydown',key),up:key => event('keyup',key)}};
  const report = await verifyInput(page,frame);
  assert.ok(disposed && !held.size && !listeners.size && !view.dolphinInputProbe);
  assert.doesNotMatch(JSON.stringify(report),/private|buttons|stick|input:|gen:/);
  assert.ok(reads <= 7*64);
  return report;
}

test('fresh SI samples confirm held, steered, recentered and released input', async () => {
  assert.deepEqual(await probe(),{available:true,reason:null,domVerified:true,trustedEvents:6,
    confirmed:6,held:true,steered:true,released:true,dispatchToSnapshotMs:{min:8,median:8,max:8}});
});

test('missing SI support and stale data leave only the independently observed DOM events', async () => {
  for (const [mode,reason] of [['unsupported','unsupported'],['malformed','stats'],
    ['stale','no-polls'],['frozen','no-polls']]) {
    const report = await probe(mode);
    assert.equal(report.reason,reason);
    assert.ok(report.domVerified && !report.available && !report.confirmed);
    assert.equal(report.dispatchToSnapshotMs,null);
  }
});

test('a wrong direction or missed release cannot qualify or produce timings', async () => {
  for (const [mode,confirmed] of [['reverse',1],['sticky',5]]) {
    const report = await probe(mode);
    assert.equal(report.reason,'no-match');
    assert.equal(report.confirmed,confirmed);
    assert.ok(report.held && report.domVerified && !report.available && !report.released);
    assert.equal(report.dispatchToSnapshotMs,null);
  }
});

test('ineligible sessions, untrusted events and interrupted presses clean up safely', async () => {
  for (const [mode,reason] of [['unfocused','unfocused'],['pressed','not-neutral'],['fence','fence'],
    ['untrusted','no-event'],['wrong-origin','probe'],['reset','inactive'],['throw','probe']]) {
    const report = await probe(mode);
    assert.equal(report.reason,reason);
    assert.ok(!report.available && !report.domVerified);
    assert.equal(report.dispatchToSnapshotMs,null);
  }
});

test('early window capture ignores idle, repeated, unrelated and subsequent events', () => {
  let capture, clock = 0;
  const view = {
    location:{origin},document:{hasFocus:() => true},performance:{now:() => ++clock},
    addEventListener(name,fn,options) {
      assert.deepEqual(options,{capture:true,passive:true});
      if (name === 'keydown') capture = fn;
    },
    removeEventListener() {}
  };
  installInputProbe({origin},view);
  const event = {type:'keydown',keyCode:90,isTrusted:true};
  capture(event);
  view.dolphinInputProbe.arm('down','z');
  capture({...event,repeat:true});
  capture({...event,keyCode:13});
  assert.equal(view.dolphinInputProbe.read(),undefined);
  capture(event);
  capture(event);
  assert.equal(view.dolphinInputProbe.read(),1);
  view.dolphinInputProbe.dispose();
  capture(event);
  assert.equal(clock,1);
});
