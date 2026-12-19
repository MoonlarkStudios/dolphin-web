// SPDX-License-Identifier: GPL-2.0-or-later
import {createTranslationPacer, scheduledLeadMs} from './translation-pacing.js';
import {beginRegionPlan} from './regions.js';
import {planMountedDisc} from './region-volume.js';
import {createAotAssemblerClient} from './devices/aot-assembler-worker.js';
import {assembleRegion} from './devices/aot-region-module.js';

// Keep module construction off the page that schedules OpenAL refills.
// The pinned client retries transport failures inline, including pending
// work on termination. A retired session must skip that last assembly.
export function createMountedAssembler(options, signal, createWorker) {
  return createAotAssemblerClient({
    options, createWorker, timeoutMs:2000,
    assembleInPlace(fragments) {
      signal.throwIfAborted();
      return assembleRegion(fragments, options).bytes;
    }
  });
}

// The frontend calls this after JSPI boot. Its save/load controls fence
// RetroArch synchronously. No command can interleave a translation slice.
// Dolphin owns CPU-side installation and re-verification after a restore.
export function beginMountedRegions(core) {
  const replay = core.presentation;
  const pacing = createTranslationPacer(() => {
    const stats = replay?.stats;
    if (!stats?.active || stats.appliedEpoch !== stats.epoch || globalThis.document?.hidden) return null;
    return scheduledLeadMs(core.AL?.currentCtx);
  });
  const session = beginRegionPlan(core, () => false, signal => planMountedDisc(core, signal),
    {createAssembler:createMountedAssembler, beforeTranslate:pacing.beforeTranslate});
  function restored() {
    session.stopWarmup();
    pacing.arm();
  }
  // The first successful restore may predate the asynchronous planner import.
  if (replay?.stats.epoch) restored();
  else replay?.resetEvents.addEventListener('change', restored, {once:true});
  return {
    metrics:() => ({...session.metrics(), translationPacing:pacing.metrics()}),
    close() {
      replay?.resetEvents.removeEventListener('change', restored);
      session.close();
    }
  };
}
