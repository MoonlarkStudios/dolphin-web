// SPDX-License-Identifier: GPL-2.0-or-later
// The usual guest trace checks thread identity and every field. Retain
// only the seven boundaries required to partition this diagnostic.
import {fragment, PilotError} from './tier-log.mjs';

export function checkpoints(marks) {
  const times = new Map();
  for (const {name, ts} of marks) {
    const index = Number(/^dolphin\.(?:break|field)\.(\d+)$/.exec(name)?.[1]);
    if (index % 240 !== 0) continue;
    if (times.has(index)) throw new PilotError('Duplicate period boundary');
    times.set(index, ts);
  }
  const result = Array.from({length:7}, (_, i) => times.get(i * 240));
  if (times.size !== result.length || result.some((ts, i) =>
    !Number.isSafeInteger(ts) || (i && ts <= result[i - 1])))
    throw new PilotError('Missing or unordered period boundary');
  return result;
}

const same = (a, b) => Math.abs(a - b) < 0.001;

function weights({coverage, fragments, estimatedMs}, names) {
  const {byFlagsMs, unmappedMs, unmappedFragments} = coverage;
  const entries = Object.entries(byFlagsMs);
  if (!Number.isSafeInteger(unmappedFragments) || unmappedFragments < 0 ||
      entries.length + unmappedFragments !== fragments.functions ||
      !Number.isFinite(unmappedMs) || unmappedMs < 0 || (!unmappedFragments && unmappedMs) ||
      entries.some(([id, ms]) => !Object.hasOwn(names, id) || !Number.isInteger(+id) ||
        !Number.isFinite(ms) || ms < 0) ||
      !same(entries.reduce((n, [, ms]) => n + ms, unmappedMs), estimatedMs.fragment))
    throw new PilotError('Missing guest fragment weight');
  return entries;
}

// Credit a function's weight only if its optimizing event had arrived
// before the relevant boundary. No assumption about tier installation.
export function observations(thread, {names, times}, {masks, turboFan}, restore, captured) {
  if (!Array.isArray(names) || names.some(n => !fragment.test(n)) ||
      new Set(names).size !== names.length)
    throw new PilotError('Invalid guest name mapping');
  if (!Number.isSafeInteger(restore) || !Number.isSafeInteger(captured) ||
      !(restore < times[0] && times.at(-1) < captured) ||
      thread.periods.length !== 6 || times.length !== 7)
    throw new PilotError('Clock outside guest profile');

  const total = thread.all.cpuProfile;
  const ms = [total.coverage.unmappedMs, 0, 0, 0];
  let beforeRestoreMs = 0, beforeGameplayMs = 0, beforePeriodMs = 0;
  const sums = new Map(weights(total, names));
  for (const [id, value] of sums) {
    ms[masks.get(names[id]) ?? 0] += value;
    const at = turboFan.get(names[id]);
    if (at < restore) beforeRestoreMs += value;
    if (at < times[0]) beforeGameplayMs += value;
  }
  for (const [i, {all}] of thread.periods.entries()) {
    if (all.fields !== 240 || !same((times[i + 1] - times[i]) / 1000, all.wallMs))
      throw new PilotError('Inconsistent guest trace duration');
    for (const [id, value] of weights(all.cpuProfile, names)) {
      sums.set(id, sums.get(id) - value);
      if (turboFan.get(names[id]) < times[i]) beforePeriodMs += value;
    }
  }
  if ([...sums.values()].some(ms => !same(ms, 0)))
    throw new PilotError('Inconsistent guest period weights');
  const [unknown, liftoffOnly, turboFanOnly, both] = ms;
  if (!(liftoffOnly + turboFanOnly + both > 0)) throw new PilotError('No matched fragment CPU');
  return {fragmentMs:total.estimatedMs.fragment, beforeRestoreMs, beforeGameplayMs, beforePeriodMs,
    estimatedMsByObservedCompilers:{unknown, liftoffOnly, turboFanOnly, both}};
}
