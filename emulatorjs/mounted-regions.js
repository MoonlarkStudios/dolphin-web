// SPDX-License-Identifier: GPL-2.0-or-later
import {createTranslationPacer, scheduledLeadMs} from './translation-pacing.js';
import {beginRegionPlan} from './regions.js';
import {planMountedDisc} from './region-volume.js';
import {createRegionStore} from './region-store.js';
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
export function beginMountedRegions(core, playing) {
  const replay = core.presentation;
  // The regular worker must not defer compilation when the guest itself
  // is starving. The endurance runner can opt in before boot.
  const pacing = core.dolphinPaceTranslation === true ? createTranslationPacer(() => {
    const stats = replay?.stats;
    if (!stats?.active || stats.appliedEpoch !== stats.epoch ||
        !playing() || globalThis.document?.hidden) return null;
    return scheduledLeadMs(core.AL?.currentCtx);
  }) : undefined;
  const session = beginRegionPlan(core, () => false, (signal, reuse) => planMountedDisc(core, signal, undefined, undefined, reuse), {
    createStore:createRegionStore,
    createAssembler:createMountedAssembler,
    loadCompiler:core.dolphinRustEnabled === false ? undefined : async (key,signal) => {
      const [{loadCompiler},{regionHash}] = await Promise.all([
        import('./compiler/index.js'),import('./devices/aot-plan.js')
      ]);
      const create = await loadCompiler(key,signal);
      return (core,options) => create(core,{...options,regionHash});
    },
    beforeTranslate:pacing && (signal => pacing.beforeTranslate(signal, replay?.stats.firstAppliedAt))
  });
  // The first successful restore may predate the asynchronous planner import.
  if (replay?.stats.epoch) session.stopWarmup();
  else replay?.resetEvents.addEventListener('change', session.stopWarmup, {once:true});
  return {
    metrics:() => ({...session.metrics(), translationPacing:pacing?.metrics()}),
    close() {
      replay?.resetEvents.removeEventListener('change', session.stopWarmup);
      session.close();
    }
  };
}
