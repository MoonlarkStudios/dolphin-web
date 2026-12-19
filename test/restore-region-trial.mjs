// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into a fresh endurance page after the passive sampler. Both
// arms defer guarded single blocks. Only dispatch into regions differs.
export function armRegionTrial(enabled) {
  const core = window.EJS_emulator.Module;
  const prefix = window.restoreWithAudioPrefix;
  if (typeof enabled !== 'boolean' || typeof prefix !== 'function' ||
      window.confirmRegionTrial || window.finishRegionTrial)
    throw Error('Invalid restore region trial');

  const delay = 600;
  function snapshot() {
    if (core !== window.EJS_emulator.Module || !core._DolphinWeb_SyncField())
      throw Error('Missing region trial field fence');
    if (core._GetPpcWasmJitEngagedFrame() !== -1)
      throw Error('Guarded blocks active during region trial');
    const ticks = (core._GetCoreTicksHigh() >>> 0) * 2**32 + (core._GetCoreTicksLow() >>> 0);
    const transfers = core._DolphinWeb_RegionTransfers();
    if (![ticks, transfers].every(Number.isSafeInteger) || transfers < 0)
      throw Error('Invalid region trial counters');
    return {ticks, transfers};
  }

  window.restoreWithAudioPrefix = async restore => {
    if (!core._DolphinWeb_SyncField()) throw Error('Could not pause before region trial');
    core._SetPpcWasmJitWarmup(1, delay);
    core._DolphinWeb_JitSetRegionsEnabled(Number(enabled));
    try {
      return await prefix(restore);
    } catch (error) {
      core._DolphinWeb_JitSetRegionsEnabled(1);
      throw error;
    }
  };

  // A pre-load counter can include transfers carried over from the last
  // slice. Check growth entirely after the measured prefix and I/O sample.
  window.confirmRegionTrial = async () => {
    delete window.confirmRegionTrial;
    try {
      const before = snapshot();
      await new Promise(resolve => setTimeout(resolve, 100));
      const after = snapshot();
      const checkTransfers = after.transfers - before.transfers;
      if (after.ticks <= before.ticks || (enabled ? checkTransfers <= 0 : checkTransfers !== 0))
        throw Error('Unconfirmed region dispatch setting');

      // The first gameplay window already fences before reporting. Read
      // CPU-owned state in that same task without draining a second time.
      window.finishRegionTrial = () => {
        delete window.finishRegionTrial;
        const start = core._GetPpcWasmJitArmStartFrame();
        const engaged = core._GetPpcWasmJitEngagedFrame();
        if (![start, engaged].every(Number.isSafeInteger) || start < 0 || engaged - start !== delay)
          throw Error('Unexpected guarded block activation');
        return {enabled, checkTransfers, guardedAfterFields:engaged - start};
      };
    } finally {
      core._DolphinWeb_JitSetRegionsEnabled(1);
    }
  };
}
