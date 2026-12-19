// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into the regular player on either side of the fields diagnostic.
// DVD spans setup through the generation check after the passive prefix.
// Only fields enables the EFB hooks, during its shorter observation.
// Neither clock describes an individual audio gap.
export function beginRestoreIo() {
  const core = window.EJS_emulator.Module;
  if (window.restoreIo || core._DolphinWeb_HarnessEnabled() !== 0)
    throw Error('Restore I/O counters busy');
  if (core._DolphinWeb_HarnessEfbSyncWords() !== 33 ||
      ![0, 1].includes(core._DolphinWeb_HarnessEfbSyncWord(0)))
    throw Error('Unknown EFB counter layout');

  const ptr = core._malloc(40) >>> 0;
  if (!ptr) throw Error('Missing DVD scratch');
  // DVDThread.cpp returns ten words. Keep the low/high halves of each
  // atomic duration together. Ignore byte totals and all content details.
  function read() {
    const w = new Uint32Array(core.HEAPU8.buffer, ptr, 10);
    core._DolphinWeb_DiscReadStats(ptr);
    const readUs = w[3] + w[4] * 2 ** 32, cpuWaitUs = w[7] + w[8] * 2 ** 32;
    if (![readUs, cpuWaitUs].every(Number.isSafeInteger)) throw Error('Invalid DVD duration');
    return {reads:w[0], readUs, maxReadUs:w[5], cpuWaits:w[6], cpuWaitUs, maxCpuWaitUs:w[9]};
  }
  try {
    core._DolphinWeb_HarnessEfbSyncReset();
    core._DolphinWeb_DiscReadStatsResetMax();
    const before = read(), start = performance.now();
    core._DolphinWeb_SetDiscReadStatsEnabled(1);
    window.restoreIo = {core, ptr, read, before, start};
  } catch (error) {
    core._free(ptr);
    throw error;
  }
}

export function endRestoreIo() {
  if (!window.restoreIo) throw Error('Missing restore I/O observation');
  const {core, ptr, read, before, start} = window.restoreIo;
  delete window.restoreIo;
  try {
    core._DolphinWeb_SetDiscReadStatsEnabled(0);
    const elapsedMs = performance.now() - start;
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || window.EJS_emulator.Module !== core ||
        core._DolphinWeb_HarnessEnabled() !== 0) throw Error('Invalid restore I/O interval');
    const dvd = read();
    // Only the DVD maxima reset. Reads and CPU waits can overlap.
    for (const key of ['reads', 'readUs', 'cpuWaits', 'cpuWaitUs']) {
      dvd[key] -= before[key];
      if (dvd[key] < 0) throw Error('DVD counter went backwards');
    }
    function check(count, total, max) {
      if (max > total || total > count * max) throw Error('Inconsistent wait counters');
    }
    check(dvd.reads, dvd.readUs, dvd.maxReadUs);
    check(dvd.cpuWaits, dvd.cpuWaitUs, dvd.maxCpuWaitUs);

    // The EFB layout version stays zero until the first completed copy.
    const words = Array.from({length:33}, (_, i) => core._DolphinWeb_HarnessEfbSyncWord(i) >>> 0);
    if (words[0] !== 1 && words.some(Boolean)) throw Error('Invalid EFB counter version');
    // A deferred flush may write several copies. Immediate writes are
    // counted one at a time. behindUs only includes work pending at exit.
    function copiesAt(base) {
      const [flushes, copies, startBehind, endBehind, waitUs, behindUs, maxWaitUs] = words.slice(base);
      const count = words.slice(base + 7, base + 15).reduce((a, b) => a + b, 0);
      const validCopies = base === 1 && flushes ? copies >= flushes : copies === flushes;
      if (count !== flushes || !validCopies || startBehind > flushes || endBehind > flushes ||
          behindUs > endBehind * maxWaitUs || behindUs > waitUs) throw Error('Inconsistent EFB counters');
      check(flushes, waitUs, maxWaitUs);
      return {flushes, copies, waitUs, maxWaitUs, behindUs};
    }
    return {elapsedMs, dvd, efb:{deferred:copiesAt(1), immediate:copiesAt(17)}};
  } finally {
    core._free(ptr);
  }
}
