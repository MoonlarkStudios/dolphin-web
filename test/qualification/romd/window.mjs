// SPDX-License-Identifier: GPL-2.0-or-later
// The core records the load clock on its CPU thread only after a state
// was applied. Read that snapshot, never a running core's live tick pair.
const check = ok => { if (!ok) throw Error('Qualification failed at guest window'); };
const count = n => Number.isSafeInteger(n) && n >= 0;
const ticksPerSecond = 486000000;

export function loadedCheckpoint(view = window) {
  const core = view.EJS_emulator.Module;
  const generation = core._GetLastLoadedCheckpointGeneration() >>> 0;
  const ticks = (core._GetLastLoadedCoreTicksHigh() >>> 0)*2**32+(core._GetLastLoadedCoreTicksLow() >>> 0);
  if ((core._GetLastLoadedCheckpointGeneration() >>> 0) !== generation) return null;
  return {generation,ticks};
}

export function coverage(before,loaded,ack,start,end,startDelayMs,endDelayMs) {
  const generation = loaded?.generation;
  check(count(before?.generation) && before.generation < 0xffff_ffff &&
    generation === before.generation+1 && count(loaded.ticks) &&
    start?.generation === generation && end?.generation === generation &&
    start.epoch === ack.epoch && end.epoch === ack.epoch && ack.appliedEpoch === ack.epoch &&
    count(start.ticks) && count(end.ticks) && end.ticks > start.ticks && start.ticks >= loaded.ticks);
  return {prior:before.generation,generation,loadedTicks:loaded.ticks,
    startGeneration:start.generation,endGeneration:end.generation,
    startEpoch:start.epoch,endEpoch:end.epoch,startDelayMs,endDelayMs};
}

// Four host reads bracket the two drained field boundaries. The
// reported CPU estimate still uses the two reads after each drain.
// The inner interval excludes the second drain. The outer includes
// both. This bounds the measured schedstat ambiguity from messaging,
// without correcting for kernel clock granularity or benchmark noise.
export function guestWindow({coverage:c,cpuMs,startTicks,endTicks,report,ack},loadedTicks) {
  check(count(c?.generation) && c.generation > 0 && c.generation <= 0xffff_ffff &&
    count(c.loadedTicks) && c.loadedTicks === loadedTicks &&
    count(startTicks) && count(endTicks) && endTicks > startTicks && startTicks >= loadedTicks &&
    [c.startDelayMs,c.endDelayMs].every(n => Number.isFinite(n) && n >= 0) &&
    Number.isFinite(cpuMs) && cpuMs > c.endDelayMs);
  coverage({generation:c.prior},{generation:c.generation,ticks:loadedTicks},ack,
    {generation:c.startGeneration,epoch:c.startEpoch,ticks:startTicks},
    {generation:c.endGeneration,epoch:c.endEpoch,ticks:endTicks},c.startDelayMs,c.endDelayMs);
  const duration = (endTicks-startTicks)/ticksPerSecond;
  check(report.guest.guestSeconds === duration);
  return {startMs:(startTicks-loadedTicks)/486000,endMs:(endTicks-loadedTicks)/486000,
    inner:(cpuMs-c.endDelayMs)/duration,outer:(cpuMs+c.startDelayMs)/duration};
}

export function compareWindows(a,d) {
  const overlapMs = Math.max(0,Math.min(a.endMs,d.endMs)-Math.max(a.startMs,d.startMs));
  const span = Math.max(a.endMs,d.endMs)-Math.min(a.startMs,d.startMs);
  return {startDeltaMs:d.startMs-a.startMs,endDeltaMs:d.endMs-a.endMs,
    overlapMs,overlapPercent:100*overlapMs/span,
    lowPercent:100*(d.inner/a.outer-1),highPercent:100*(d.outer/a.inner-1)};
}
