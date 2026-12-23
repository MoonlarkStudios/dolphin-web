// SPDX-License-Identifier: GPL-2.0-or-later
import {withContenders} from './contention.mjs';
import {localPlan,observe} from './isolation.mjs';
import {accuracy,calibration,throughput} from './settings.mjs';
import {withWorker} from './worker.mjs';

export {profiles} from './settings.mjs';

// Partial contention is nonlinear. A proportional step can oscillate
// between too fast and too slow. Once bracketed, halve that interval.
export function nextDuty(attempts,target) {
  let lower = 0, upper = 1;
  for (const {duty,percent} of attempts) {
    if (percent > target) lower = Math.max(duty,lower);
    else upper = Math.min(duty,upper);
  }
  if (lower > 0 && upper < 1 && lower < upper) return (lower+upper)/2;
  const {duty,percent} = attempts.at(-1);
  return Math.min(1,Math.max(0.05,duty + 0.009 * (percent - target)));
}

export async function tune({sample,triplet},{target,cores},set) {
  const baseline = await triplet();
  const attempts = [];
  // A runnable worker can migrate away from a partially busy CPU. On a
  // half-speed target start with one continuously runnable peer per CPU.
  // The lighter profiles use the measured error to adjust initial duty.
  const partialPair = cores === 2 && target !== 50;
  let duty = target === 50 ? 1 : (1 - target/100) * (partialPair ? 1.30 : 1.45);
  if (target !== 100) {
    const base = throughput(baseline);
    for (let i = 0; i < 5; ++i) {
      await set(duty);
      const readings = partialPair ? await triplet() : [await sample(800)];
      const rate = partialPair ? throughput(readings) : 1000*readings[0].iterations/readings[0].ms;
      const percent = 100*rate/base;
      attempts.push({duty,percent,readings});
      if (Math.abs(percent - target) < 1.5 || i === 4) break;
      duty = nextDuty(attempts,target);
    }
  }
  return {duty,attempts,...calibration(baseline,await triplet())};
}

// Launch a new sandboxed Chromium under the same taskset as this Node
// process. The callback owns its pages. Finish playback and close them
// before returning, so post calibration sees the worker in isolation.
export async function withHardware(browser, name, cpus, run) {
  const plan = localPlan(name,cpus);
  const session = await browser.newBrowserCDPSession();
  try {
    const outcome = await withContenders(plan,async ({owners,set}) => {
      function measured(callback) {
        return withWorker(browser,w => observe(session,plan,owners,() => callback(w)));
      }
      const pre = await measured(w => tune(w,plan,set));
      const trial = await observe(session,plan,owners,run);
      const post = await measured(async w => {
        const loaded = await w.triplet();
        if (owners.length) await set(0);
        return calibration(await w.triplet(),loaded);
      });
      const before = pre.result, after = post.result;
      const checks = accuracy(plan.target,before,after);
      const windows = [pre.evidence,trial.evidence,post.evidence];
      const noQuota = windows.every(t => t.aggregateQuotas.length === 0);
      const isolation = {exclusiveReservation:false,affinityVerified:windows.every(t => t.affinityVerified),
        pressureObserved:owners.length ? trial.evidence.contenderPercent.every(p => p > 0) : null,
        lowResidual:windows.every(t => t.unaccountedPercent <= 5),
        lowSiblingActivity:windows.every(t => (t.smtBusyPercent ?? 0) <= 5)};
      return {result:trial.result,hardware:{
        ...plan,method:'worker-wasm-v1',contenders:owners.length,before,after,...checks,noQuota,isolation,
        observed:{before:pre.evidence,run:trial.evidence,after:post.evidence}
      }};
    });
    outcome.hardware.contendersStopped = true;
    return outcome;
  } finally {
    await session.detach();
  }
}
