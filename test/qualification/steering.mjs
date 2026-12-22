// SPDX-License-Identifier: GPL-2.0-or-later
// Compare worker timestamps against a deliberately moved input. No CPU
// score, raw guest clocks, input names, paths or arbitrary text leave here.
import {active,check,count,examine,finite,number,positive,table} from './records.mjs';
import {steeringPlan} from './romd/steering.mjs';
import {coverage} from './romd/window.mjs';
import {directTable} from './direct.mjs';
import {isDeepStrictEqual as same} from 'node:util';

const time = n => finite(n) && n >= 0;
const ten = values => Array.isArray(values) && values.length === 10;

function commands({timing:t,events:e,start,end},condition) {
  const schedule = [0,2000,4000,6000,8000,10000,12000,14000,16000,
    condition === 'standard' ? 18000 : 19300];
  check(t.condition === condition && same(t.scheduledMs,schedule) &&
    [t.startedMs,t.lateMs,t.downMs,t.upMs,e.down,e.up].every(ten) &&
    time(t.startOffsetMs) && time(t.uncertaintyMs) && time(e.uncertaintyMs) &&
    typeof e.valid === 'boolean' && t.aligned === (t.uncertaintyMs <= 25) &&
    t.late === t.lateMs.some(n => n > 100));
  // The outer bracket already includes the uncertainty of the iframe sample.
  const errorMs = t.uncertaintyMs;
  check(errorMs >= e.uncertaintyMs);
  check(t.upMs[9] >= 20000 && t.startOffsetMs+errorMs >= start.atMs);
  let prev = start.atMs-1, maxDeliveryLagMs = 0;
  for (let i = 0; i < 10; ++i) {
    const down = t.downMs[i], up = t.upMs[i];
    check(time(down) && time(up) && down <= up && (!i || down >= t.upMs[i-1]) &&
      t.startedMs[i] === (i ? t.upMs[i-1] : down) &&
      t.lateMs[i] === t.startedMs[i]-schedule[i] && t.lateMs[i] >= 0);
    for (const [event,at,due] of [[e.down[i],down,schedule[i]],[e.up[i],up,schedule[i+1] ?? 20000]]) {
      const request = t.startOffsetMs+at;
      check(time(event.eventMs) && time(event.deliveryMs) &&
        event.eventMs >= start.atMs-1 && event.deliveryMs <= end.atMs+1 &&
        event.deliveryMs >= prev && event.eventMs <= event.deliveryMs+1 &&
        request+errorMs >= start.atMs && request <= end.atMs+errorMs &&
        event.deliveryMs+errorMs >= request);
      prev = event.deliveryMs;
      maxDeliveryLagMs = Math.max(maxDeliveryLagMs,prev-t.startOffsetMs-due);
    }
  }
  const requestedMs = t.startOffsetMs+t.startedMs[9];
  const releaseMs = e.up[8].deliveryMs;
  const deliveryMs = e.down[9].deliveryMs;
  return {requestedMs,releaseMs,deliveryMs,errorMs,maxDeliveryLagMs,
    inputClean:e.valid && t.aligned && !t.late && e.uncertaintyMs <= 10 && maxDeliveryLagMs+errorMs <= 100};
}

export function compareSteering(records) {
  const order = steeringPlan();
  check(Array.isArray(records) && records.length === order.length);
  const runs = records.map(examine), first = records[0];
  if (first.direct) directTable(runs);
  const observations = runs.map(({row:r,clean,plan},i) => {
    const {report:w,steering:{proof,start,end},ack} = r;
    check(r.position === i && r.level === 'compatibility' && r.variant === 'baseline' &&
      r.placement == null && r.worker == null && r.compiler == null && r.assembly == null &&
      r.diagnostics && r.motionEnabled === false && w.motion == null && r.seconds === 20 &&
      ['suite','profile','browser','identity'].every(k => r[k] === first[k]) &&
      same(plan,runs[0].plan) && r.direct?.ownerDigest === first.direct?.ownerDigest &&
      !!r.direct === !!first.direct && r.restored && ack?.pausedAtAck && ack.silentAtAck &&
      r.listenerActive && active(w) && w.regions?.ready && !w.regions.fallback &&
      count(r.chainedDelta) && r.chainedDelta > 0 && w.guest.fences === 2);
    check(same(proof,coverage({generation:proof.prior},
      {generation:proof.generation,ticks:first.steering.proof.loadedTicks},ack,start,end,null,null)) &&
      (end.ticks-start.ticks)/486000000 === w.guest.guestSeconds &&
      time(start.atMs) && positive(end.atMs) && positive(w.elapsedMs) && end.atMs <= w.elapsedMs+1 &&
      Math.abs(end.atMs-start.atMs-w.guest.elapsedMs) < 0.001);
    const {maxMs,maxEndMs,hz,frames,p99Ms,firstMs,ageMs} = w.worker.fresh;
    check(positive(maxMs) && positive(maxEndMs) && maxEndMs >= maxMs && maxEndMs <= w.elapsedMs+1 &&
      positive(hz) && positive(p99Ms) && count(frames) && frames === w.worker.new &&
      frames > 1 && w.worker.invalidFrames === 0 && time(firstMs) && time(ageMs) &&
      firstMs <= maxEndMs-maxMs+1 && maxEndMs <= w.elapsedMs-ageMs+1);
    const inputs = commands(r.steering,order[i]);
    const gapStartMs = maxEndMs-maxMs;
    const beforeRequest = maxEndMs+inputs.errorMs < inputs.requestedMs;
    // A partial interval at either edge can hide a longer interruption.
    // Require evidence of continued submissions after the switch as well.
    const covered = firstMs < maxMs && ageMs < maxMs && w.elapsedMs-ageMs > inputs.deliveryMs;
    return {condition:order[i],clean,...inputs,firstMs,ageMs,covered,
      guestStartMs:(start.ticks-proof.loadedTicks)/486000,
      speedPercent:w.guest.speedPercent,hz,p99Ms,gapStartMs,gapEndMs:maxEndMs,gapMs:maxMs,beforeRequest};
  });
  return {clean:observations.every(r => r.clean && r.inputClean && r.covered),observations};
}

export function steeringTable(records) {
  const {clean,observations} = compareSteering(records);
  return ['Final steering change and longest observed complete fresh worker interval in observer ms.',
    table(['Mode','Guest start','Request','Release','Next down','± ms','Gap start','Gap end','Gap ms','Ended earlier'],
      observations.map(r => [r.condition,...[r.guestStartMs,r.requestedMs,r.releaseMs,r.deliveryMs,r.errorMs,
        r.gapStartMs,r.gapEndMs,r.gapMs].map(n => number(n)),r.beforeRequest ? 'yes' : '-'])),
    clean ? 'Calibration, isolation, window coverage and input checks passed.' :
      'Check calibration, isolation, coverage or delayed commands.',
    'Guest start is relative to restore. The request starts by releasing the old direction.',
    'DOM delivery and worker submission cannot establish guest input consumption or display time.'];
}
