// SPDX-License-Identifier: GPL-2.0-or-later
// Admission diagnostics use a private archive with the same region-RFI
// compiler. Never select that archive from the timing matrix.
const modes = ['observe', 'pull'];
export function serviceMode(mode, {variant, refill, refillTrace, lateProfile}) {
  if (mode === undefined) return;
  if (!modes.includes(mode) || variant?.build !== 'worker-regions' || variant.folder !== 'region-rfi/' ||
      refill !== 'normal' || refillTrace !== '1' || lateProfile !== undefined)
    throw Error('Use BENCH_SERVICE=observe|pull only with a prearmed region-rfi worker refill trace');
  return mode;
}

// Playwright serializes these two functions independently.
export function selectService(mode) {
  const c = window.EJS_emulator.Module;
  if (typeof c._DolphinGuestServiceStats !== 'function' || c._DolphinGuestServiceStats() ||
      c._DolphinGuestService?.(mode === 'pull' ? 2 : 1) !== 1)
    throw Error('Worker service probe unavailable');
}

export function readService() {
  const c = window.EJS_emulator.Module;
  const report = c._DolphinGuestServiceStats();
  if (!report) throw Error('Worker service did not finish warmup or repay all advances');
  return JSON.parse(c.UTF8ToString(report));
}

export function checkService(s, mode) {
  const counts = (...ns) => ns.every(n => Number.isSafeInteger(n) && n >= 0);
  // This replay keeps the port's rate trim at zero. The 384-frame cap
  // spans up to three 128-frame hops per FIFO, including partial pulls.
  const valid = (early, all) => early && all &&
    counts(early.fresh, all.fresh, all.replayed, all.stale) && all.fresh + all.replayed + all.stale > 0 &&
    early.fresh <= Math.min(all.fresh, 3 * s.pulls) && early.replayed === 0 && early.stale === 0;
  const p = s?.peak;
  if (!p || !modes.includes(mode) || s.mode !== mode || s.fields !== 300 ||
      !counts(s.slices, s.delayed, s.ready, s.checks, s.pulls, s.frames, s.debited,
        p.field, p.slices, p.frames, p.dmaPublished, p.streamPublished, p.dmaReady, p.streamReady, p.pairedReady) ||
      s.delayed > s.fields || 2 * s.delayed > s.slices || s.ready > s.delayed ||
      (mode === 'observe' && s.checks) || s.checks > 3 * s.ready ||
      s.pulls > s.checks || s.pulls > s.ready || s.pulls > s.frames ||
      s.frames > 384 * s.pulls || s.debited !== s.frames ||
      p.field >= s.fields || !Number.isFinite(p.ms) || p.ms < 0 || p.slices > s.slices ||
      p.dmaReady > 254 || p.streamReady > 254 || p.pairedReady > Math.min(p.dmaReady, p.streamReady) ||
      p.frames > Math.min(s.frames, 384, p.pairedReady * 128) || (p.frames && p.slices < 2) ||
      !valid(s.dma, s.allDma) || !valid(s.stream, s.allStream))
    throw Error('Inconsistent worker service evidence');
}
