// SPDX-License-Identifier: GPL-2.0-or-later
// Opt in only after creating a checkpoint, before restoring it for play.
// Keyboard actions affect the current game and SyncField drains work. No
// hook, diagnostic read or synthetic button state belongs in the trial.
const sequence = [
  ['down','z',true,0], ['down','h',true,1], ['up','h',true,0],
  ['down','f',true,-1], ['up','f',true,0], ['up','z',false,0]
];

// Install at document start via context.addInitScript, before page
// listeners can consume the event. Never retain an event or a key log.
export function installInputProbe({origin}, view = window) {
  if (!origin || view.location.origin !== origin || view.dolphinInputProbe) return;
  let expected, at;
  function receive(event) {
    if (!expected || !event.isTrusted || event.repeat || event.type !== expected.type ||
        event.keyCode !== expected.code || !view.document.hasFocus() || view.document.hidden) return;
    at = view.performance.now();
    expected = undefined;
  }
  for (const type of ['keydown','keyup'])
    view.addEventListener(type,receive,{capture:true,passive:true});
  view.dolphinInputProbe = {
    arm(action,key) {
      at = undefined;
      // EmulatorJS 4.2.3 matches KeyboardEvent.keyCode in keyChange.
      expected = {type:'key'+action,code:key.toUpperCase().charCodeAt(0)};
    },
    read:() => at,
    dispose() {
      expected = at = undefined;
      for (const type of ['keydown','keyup']) view.removeEventListener(type,receive,true);
      delete view.dolphinInputProbe;
    }
  };
}

// Serialized into the actual player iframe. Keep the SI snapshot, key
// codes and controller data here. The public report has no raw key data.
function attach(steps, view = window) {
  const {document,performance,EJS_emulator:e} = view;
  const c = e?.Module, input = view.dolphinInputProbe;
  const epoch = c?.presentation?.stats?.epoch;
  const timings = [];
  let reason = null, trustedEvents = 0, i = 0, previous;
  const stop = why => {
    reason = why;
    return false;
  };
  function active() {
    if (document.hidden || !document.hasFocus()) return stop('unfocused');
    const stats = c?.presentation?.stats;
    if (view.EJS_emulator !== e || !e.started || e.paused || e.Module !== c || !stats?.active ||
        stats.epoch !== epoch || stats.appliedEpoch !== epoch) return stop('inactive');
    return true;
  }

  function sample() {
    if (!c._DolphinWeb_SyncField()) return stop('fence');
    // PadDebugStats records the connected first port's most recent SI
    // poll. A cached XFB string may still describe an earlier poll.
    const text = c.UTF8ToString(c._GetVideoStats());
    const m = / pad polls:(\d+) updates:\d+ input:[0-9a-f]+ gen:(\d+) buttons:([0-9a-f]+) stick:(\d+),(\d+) /i.exec(text);
    if (!m) return stop('stats');
    const poll = +m[1], generation = +m[2], buttons = parseInt(m[3],16), x = +m[4], y = +m[5];
    if (poll > 0xffffffff || generation > 0xffffffff || buttons > 65535 || x > 255 || y > 255)
      return stop('stats');
    return {poll,generation,buttons,x,y};
  }

  async function observe(held, direction, start) {
    // Each transition has a one-second polling budget. The synchronous
    // engine fence can itself overrun this bound on a stalled worker.
    const deadline = start + 1000;
    let advanced = false;
    for (let n = 0; n < 64 && performance.now() < deadline; ++n) {
      if (!active()) return;
      const s = sample();
      if (!s) return;
      if (s.poll > (previous?.poll ?? 0) && s.generation > (previous?.generation ?? 0)) {
        advanced = true;
        if (s.buttons === (held ? 0x100 : 0) && s.x === 128 + direction*101 && s.y === 128) {
          if (previous) timings.push(performance.now()-start);
          previous = s;
          return;
        }
      }
      await new Promise(resolve => view.setTimeout(resolve,16));
    }
    stop(advanced ? previous ? 'no-match' : 'not-neutral' : 'no-polls');
  }

  return {
    async begin() {
      if (!input) return stop('probe');
      if (!active()) return false;
      if (['_DolphinWeb_SyncField','_GetVideoStats','UTF8ToString'].every(k => typeof c[k] === 'function'))
        await observe(false,0,performance.now());
      else reason = 'unsupported';
      if (reason === 'not-neutral' || reason === 'fence' || !active()) return false;
      input.arm(...steps[i]);
      return true;
    },
    async next() {
      if (!active()) return false;
      const eventAt = input.read();
      if (!Number.isFinite(eventAt)) return stop('no-event');
      ++trustedEvents;
      if (!reason) await observe(steps[i][2],steps[i][3],eventAt);
      ++i;
      if (i < steps.length) input.arm(...steps[i]);
      return reason !== 'fence' && active();
    },
    finish() {
      input?.dispose();
      return {reason,trustedEvents,timings};
    }
  };
}

function report({reason,trustedEvents,timings}) {
  const confirmed = timings.length;
  const domVerified = trustedEvents === sequence.length;
  const available = !reason && domVerified && confirmed === sequence.length;
  const values = timings.slice().sort((a,b) => a-b);
  return {available,reason,domVerified,trustedEvents,confirmed,held:confirmed >= 1,
    steered:confirmed >= 5,released:confirmed === sequence.length,
    // DOM capture to first matching fenced XFB stats read. Includes
    // Playwright turnaround, SI/XFB cadence, polling and fence delays.
    // This cannot measure physical input, game response or scanout.
    dispatchToSnapshotMs:available ?
      {min:values[0],median:(values[2]+values[3])/2,max:values[5]} : null};
}

export async function verifyInput(page,frame) {
  const held = new Set();
  let probe, result, error;
  try {
    const owner = await frame.frameElement();
    try { await owner.focus(); } finally { await owner.dispose(); }
    probe = await frame.evaluateHandle(attach,sequence);
    if (await frame.evaluate(p => p.begin(),probe)) {
      for (const [action,key] of sequence) {
        if (action === 'down') held.add(key);
        await page.keyboard[action](key);
        if (action === 'up') held.delete(key);
        if (!await frame.evaluate(p => p.next(),probe)) break;
      }
    }
  } catch { error = 'probe'; }
  finally {
    if (probe) {
      try { result = await frame.evaluate(p => p.finish(),probe); }
      catch { error = 'probe'; }
      try { await probe.dispose(); } catch { error = 'probe'; }
    }
    for (const key of [...held].reverse()) {
      try { await page.keyboard.up(key); } catch { error = 'release'; }
    }
  }
  return report(error ? {reason:error,trustedEvents:0,timings:[]} : result);
}
