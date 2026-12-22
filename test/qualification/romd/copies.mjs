// SPDX-License-Identifier: GPL-2.0-or-later
// Serialize into one disposable diagnostic player after armRings(). The
// headroom counters stay enabled until the player closes. Copy commands
// count before presentation. DVD and EFB times accrue at completion.
export function armCopies() {
  const w = window, e = w.EJS_emulator, core = e?.Module;
  const check = (ok,why) => { if (!ok) throw Error('Picture copies failed at '+why); };
  const pin = 'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6';
  const meta = w.document.querySelector('meta[name="romd-dolphin"]');
  check(!w.dolphinCopies && w.dolphinRings && w.crossOriginIsolated &&
    meta?.content === 'release:4.2.3-5:'+pin+':1' &&
    new URL(w.EJS_pathtodata,w.location.origin).href === w.location.origin+'/dolphin/4.2.3-5/data/',
    'release');
  const stats = core?._DolphinWeb_HeadroomStats;
  const heap = core?.HEAPU8?.buffer;
  check(!w.restoreIo && typeof stats === 'function' && heap instanceof SharedArrayBuffer &&
    typeof core._malloc === 'function' && typeof core._free === 'function' &&
    typeof core._DolphinWeb_DiscReadStats === 'function' &&
    typeof core._DolphinWeb_SetDiscReadStatsEnabled === 'function' &&
    typeof core._DolphinWeb_HarnessEfbSyncWord === 'function' &&
    core._DolphinWeb_HarnessEfbSyncWords?.() === 33 &&
    typeof core._DolphinWeb_HarnessLoadStats === 'function' &&
    typeof core._DolphinWeb_HarnessLoadStatsEnable === 'function' &&
    core._DolphinWeb_HarnessLoadStatsWords?.() === 16 &&
    typeof core._GetLastLoadedCheckpointGeneration === 'function' &&
    typeof core._DolphinWeb_HarnessLoadGeneration === 'function','exports');
  const generation = core._DolphinWeb_HarnessLoadGeneration() >>> 0;
  const epoch = core.presentation?.stats?.epoch;
  const ptr = stats(-1) >>> 0;
  check(ptr && !(ptr%8) && ptr+96 <= heap.byteLength,'address');
  const head = new Uint32Array(heap,ptr,4);
  const fields = new Float64Array(heap,ptr+16,10);
  function validate() {
    const p = core.presentation?.stats;
    check(w.EJS_emulator === e && e.Module === core && e.started && !e.paused &&
      p?.active && p.direct && Number.isSafeInteger(epoch) && epoch > 0 &&
      p.epoch === epoch && p.appliedEpoch === epoch,'player');
    check(generation && (core._DolphinWeb_HarnessLoadGeneration() >>> 0) === generation &&
      (core._GetLastLoadedCheckpointGeneration() >>> 0) === generation,'restore');
    // armRings owns the common switch used by both EFB sync paths.
    check(core._DolphinWeb_HarnessEnabled?.() === 1,'EFB recording');
    check(core._DolphinWeb_HeadroomStats === stats && core.HEAPU8?.buffer === heap &&
      (stats(-1) >>> 0) === ptr && head[0] === 1 && head[1] === 96 && head[2] <= 1,'layout');
  }

  const rows = [];
  const now = () => w.performance.timeOrigin+w.performance.now();
  let previous, timer, producer, recording = false, failed = false, attempts = 0;
  let scratch = 0, dvd, discEnabled = false;
  let version = 0, deferred = 0, immediate = 0;
  function stop() {
    if (timer !== undefined) w.clearInterval(timer);
    timer = undefined;
    try {
      if (discEnabled) {
        discEnabled = false;
        core._DolphinWeb_SetDiscReadStatsEnabled(0);
      }
    } finally {
      try {
        if (recording) {
          recording = false;
          core._DolphinWeb_HarnessLoadStatsEnable(0);
        }
      } finally {
        if (scratch) {
          const owned = scratch;
          scratch = 0;
          core._free(owned);
        }
      }
    }
  }
  function efbWait() {
    const word = i => core._DolphinWeb_HarnessEfbSyncWord(i) >>> 0;
    let layout = word(0);
    if (!layout && !version) {
      // The first completed copy publishes version 1 before any fields.
      // Allow that transition during the check of the pristine array.
      let empty = true;
      for (let i = 1; i < 33; ++i) if (word(i)) empty = false;
      layout = word(0);
      if (!layout && empty) return 0;
    }
    check(layout === 1,'EFB layout');
    version = layout;
    const d = word(5), i = word(21);
    check(d >= deferred && i >= immediate,'EFB reset');
    deferred = d;
    immediate = i;
    return d+i;
  }
  function io() {
    // DVDThread.cpp snapshots each atomic duration once into low and
    // high words. Reads and CPU waits can overlap and finish separately.
    core._DolphinWeb_DiscReadStats(scratch);
    const total = i => dvd[i]+dvd[i+1]*2**32;
    const values = {discReads:dvd[0],discReadUs:total(3),discWaits:dvd[6],
      discWaitUs:total(7),efbWaitUs:efbWait()};
    const prior = rows.at(-1)?.work;
    for (const [key,value] of Object.entries(values))
      check(Number.isSafeInteger(value) && value >= (prior?.[key] ?? 0),'I/O counters');
    return values;
  }
  function sample() {
    check(++attempts <= 4096,'limit');
    validate();
    if (!head[2]) {
      check(!previous,'disabled');
      return;
    }
    // Same whole-field double read as occupancy-stats.js. Bound the first
    // read in host time even if the count advances during the second.
    const from = now();
    const a = fields.slice(), b = fields.slice();
    // HarnessLoadStats v2. These fields can overlap, particularly
    // pipeline time and shader translation. Never add their durations.
    const load = i => Atomics.load(producer,i);
    check(load(0) === 2,'layout');
    const work = {cpuSleepUs:a[1],gpuWorkUs:a[2],flushWaitUs:a[5],consumerWaitUs:a[7],
      guestTicks:a[8],presentSleepUs:a[9],textures:load(1),decodeUs:load(3),uploadUs:load(4),
      shaders:load(5),pipelines:load(8),pipelineUs:load(9),glslangUs:load(10),nagaUs:load(11),
      ...io()};
    const to = now();
    check(Number.isFinite(to) && from >= (rows.at(-1)?.to ?? 0) &&
      to >= from,'clock');
    for (let i = 0; i < fields.length; ++i)
      check(Number.isFinite(b[i]) && a[i] >= (previous?.[i] ?? 0) && b[i] >= a[i],'reset');
    check(head[2] === 1 && Number.isSafeInteger(a[3]) && Number.isSafeInteger(b[3]),'count');
    previous = b;
    rows.push({from,to,copies:a[3],work});
  }
  // The CPU applies a request at a subsequent throttle. The GPU clears
  // its fields on its next update. Never reset an existing observation.
  validate();
  efbWait();
  if (!head[2]) check((stats(0) >>> 0) === ptr,'enable');
  try {
    core._DolphinWeb_HarnessLoadStatsEnable(1);
    recording = true;
    const base = core._DolphinWeb_HarnessLoadStats() >>> 0;
    check(base && !(base%4) && base+64 <= heap.byteLength &&
      (base+64 <= ptr || ptr+96 <= base),'address');
    producer = new Uint32Array(heap,base,16);
    check(Atomics.load(producer,0) === 2,'layout');
    scratch = core._malloc(40) >>> 0;
    check(scratch && !(scratch%4) && scratch+40 <= heap.byteLength &&
      (scratch+40 <= ptr || ptr+96 <= scratch) &&
      (scratch+40 <= base || base+64 <= scratch),'DVD scratch');
    dvd = new Uint32Array(heap,scratch,10);
    // The disposable player has no concurrent DVD observer. Do not
    // reset maxima, wait histograms or any pre-existing totals.
    discEnabled = true;
    core._DolphinWeb_SetDiscReadStatsEnabled(1);
    sample();
    timer = w.setInterval(() => {
      try { sample(); }
      catch {
        failed = true;
        stop();
      }
    },25);
  } catch (error) {
    stop();
    throw error;
  }
  w.dolphinCopies = {
    stop,
    read() {
      check(!failed && timer !== undefined,'sampling');
      try {
        sample();
        check(rows.length >= 2,'activation');
        return rows;
      } finally { stop(); }
    }
  };
}
