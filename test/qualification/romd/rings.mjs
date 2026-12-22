// SPDX-License-Identifier: GPL-2.0-or-later
// Serialize into the verified diagnostic player after restore, before
// the observer window. Read once after its final fence. Both rings use
// emscripten_get_now (epoch ms). Keep absolute times inside the frame.
export function armRings() {
  const w = window, e = w.EJS_emulator, core = e?.Module;
  const check = (ok,why) => { if (!ok) throw Error('Picture rings failed at '+why); };
  const pin = 'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6';
  const meta = w.document.querySelector('meta[name="romd-dolphin"]');
  check(!w.dolphinRings && w.crossOriginIsolated && meta?.content === 'release:4.2.3-5:'+pin+':1' &&
    new URL(w.EJS_pathtodata,w.location.origin).href === w.location.origin+'/dolphin/4.2.3-5/data/',
    'release');
  const exports = ['Enable','Enabled','CaptureState','LoadGeneration','SwapsEnable','SwapsEnabled',
    'ViRing','ViRingHead','ViRingCapacity','SwapRing','SwapRingHead','SwapRingCapacity'];
  const h = Object.fromEntries(exports.map(key => [key,core?.['_DolphinWeb_Harness'+key]]));
  check(Object.values(h).every(f => typeof f === 'function') &&
    typeof core?._GetLastLoadedCheckpointGeneration === 'function','exports');
  const now = () => w.performance.timeOrigin+w.performance.now();
  const capacity = 8192, size = 32;
  const generation = h.LoadGeneration() >>> 0;
  const epoch = core.presentation?.stats?.epoch;
  function validate() {
    const stats = core.presentation?.stats;
    check(w.EJS_emulator === e && e.Module === core && e.started && !e.paused && stats?.active &&
      stats.direct && Number.isSafeInteger(epoch) && epoch > 0 && stats.epoch === epoch &&
      stats.appliedEpoch === epoch,'player');
    check(generation > 0 && (h.LoadGeneration() >>> 0) === generation &&
      (core._GetLastLoadedCheckpointGeneration() >>> 0) === generation,'restore');
    check(h.CaptureState() === 0,'capture');
    check(h.ViRingCapacity() === capacity && h.SwapRingCapacity() === capacity,'capacity');
  }
  validate();
  check(!h.Enabled() && !h.SwapsEnabled(),'busy');
  const firstVi = h.ViRingHead() >>> 0, firstSwap = h.SwapRingHead() >>> 0;
  const start = now();
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    // SwapsEnabled() is gated by Enabled(). Check it first.
    try {
      h.SwapsEnable(0);
      check(h.SwapsEnabled() === 0,'swap stop');
    } finally {
      h.Enable(0);
      check(h.Enabled() === 0,'stop');
    }
  }

  // dolphin_web_discio.cpp publishes the next head after committing
  // the entry's even sequence. Never report partial or lost samples.
  function entries(heap,ptr,first,end,until,swap) {
    check(end > first && end-first <= capacity,'head');
    const words = new Uint32Array(heap,ptr,capacity*size/4);
    const times = new Float64Array(heap,ptr,capacity*size/8);
    const known = n => n === 0xffffffff ? null : n;
    const rows = [];
    for (let n = first; n < end; ++n) {
      const i = (n%capacity)*(size/4);
      const seq = (2*(n+1)) >>> 0;
      check(Atomics.load(words,i) === seq,'sequence');
      const id = words[i+1], at = times[i/2+1];
      const row = {id,at};
      if (swap) {
        // Timestamp of swap pull, before ViSwap runs. A fresh XFB
        // identity says nothing about GPU completion or display.
        const flags = words[i+6];
        check(flags <= 2,'flags');
        Object.assign(row,{fresh:flags === 1,held:flags === 2,
          behind:known(words[i+4]),bytes:known(words[i+5])});
      }
      check(Atomics.load(words,i) === seq,'torn entry');
      const prior = rows.at(-1);
      check(id && (!prior || id === prior.id+1) && at >= (prior?.at ?? start) && at <= until,'order');
      rows.push(row);
    }
    return rows;
  }

  try {
    // The swap ring is allocated lazily. Arm its flag before opening
    // the common gate so neither writer runs during allocation.
    h.SwapsEnable(1);
    h.Enable(1);
    const heap = core.HEAPU8?.buffer;
    const vi = h.ViRing() >>> 0, swap = h.SwapRing() >>> 0;
    const fits = ptr => ptr > 0 && ptr%8 === 0 && ptr+capacity*size <= heap.byteLength;
    check(heap instanceof SharedArrayBuffer && fits(vi) && fits(swap) &&
      Math.abs(vi-swap) >= capacity*size,'layout');
    function active() {
      validate();
      check(h.Enabled() === 1 && h.SwapsEnabled() === 1,'activation');
      check(core.HEAPU8?.buffer === heap && (h.ViRing() >>> 0) === vi &&
        (h.SwapRing() >>> 0) === swap,'layout changed');
    }
    active();
    w.dolphinRings = {
      stop,
      read() {
        check(!stopped,'stopped');
        try {
          active();
          // A swap can lag its VI, including at the final boundary.
          // Snapshot swaps first to avoid an unmatched trailing swap.
          const endSwap = h.SwapRingHead() >>> 0, endVi = h.ViRingHead() >>> 0;
          const until = now();
          stop();
          const rows = {vi:entries(heap,vi,firstVi,endVi,until,false),
            swaps:entries(heap,swap,firstSwap,endSwap,until,true)};
          validate();
          return rows;
        } finally { stop(); }
      }
    };
  } catch (error) {
    stop();
    throw error;
  }
}
