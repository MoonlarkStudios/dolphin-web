// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {core, digest} from '../../scripts/player-package.mjs';
import {readService} from '../worker-service.mjs';

const requests = new Map([['observe', 3], ['advance', 4]]);

export function usesDeliveryProbe(mode) {
  if (mode === undefined || mode === 'control') return false;
  if (mode === 'worklet' || mode === 'guarded' || requests.has(mode)) return true;
  throw Error('ENDURANCE_AUDIO_DELIVERY must be control, worklet, guarded, observe or advance');
}

// Swap one verified response in memory. No experiment files enter the release.
export function deliveryTrial(routes) {
  const directory = 'libretro-build/audio-production/';
  const archive = readFileSync(directory + 'dolphin-thread-wasm.data');
  const probeArchiveSha256 = digest(archive);
  if (JSON.parse(readFileSync(directory + 'worker.json')).archive !== probeArchiveSha256)
    throw Error('Mismatched audio probe archive');
  for (const file of ['capture', 'report', 'execution', 'meter', 'processor', 'production', 'ring', 'timeline', 'render-clock'])
    routes.set('/delivery/' + file + '.js', 'test/audio-delivery/' + file + '.js');
  return {probeArchiveSha256, transform:(route, body) => route === '/' + core ? archive : body};
}

export function armDelivery(page, mode) {
  return page.evaluate(async ({request, guarded}) => {
    const start = performance.now();
    const {capture} = await import('/delivery/capture.js');
    const core = window.EJS_emulator.Module;
    window.finishDelivery = await capture(core, guarded);
    if (request && core._DolphinGuestService?.(request) !== 1)
      throw Error('Audio service request rejected');
    return performance.now() - start;
  }, {request:requests.get(mode), guarded:mode === 'guarded'});
}

export function detachDelivery(page, seconds) {
  return page.evaluate(duration => {
    const start = performance.now();
    window.analyzeDelivery = window.finishDelivery(duration);
    delete window.finishDelivery;
    return performance.now() - start;
  }, seconds);
}

// A publication can precede the corresponding dequeue. Retain replay
// and stale counts even for a completed, fully repaid advance.
function checkService(s, mode) {
  const counts = (...ns) => ns.every(n => Number.isSafeInteger(n) && n >= 0);
  // A short grant may use only interpolator history. At most one dequeue
  // per channel is possible for each stereo frame passed to the mixer.
  const reads = (early, all) => ['fresh','replayed','stale'].every(key =>
    counts(early?.[key], all?.[key]) && early[key] <= all[key]) &&
    counts(all.dropped, all.skipped, all.published) && all.fresh + all.skipped <= all.published &&
    all.fresh + all.replayed + all.stale > 0 && early.fresh + early.replayed + early.stale <= s.frames;
  const p = s?.peak;
  if (!p || s.mode !== mode || s.fields !== 300 ||
      !counts(s.slices, s.delayed, s.ready, s.eligible, s.checks, s.pulls, s.frames, s.debited, s.packets, s.withoutPacket,
        p.field, p.slices, p.frames, p.dmaPublished, p.streamPublished, p.dmaReady, p.streamReady, p.pairedReady) ||
      s.delayed > s.fields || 2 * s.delayed > s.slices || s.ready > s.delayed ||
      s.eligible > Math.min(s.fields, s.slices) || s.checks > s.eligible || s.pulls > s.checks ||
      (mode === 'observe' ? s.checks !== 0 : !s.pulls && s.checks !== s.eligible) ||
      s.frames < s.pulls || s.frames > 256 * s.pulls || s.frames !== s.debited ||
      s.withoutPacket > s.pulls || s.packets < s.pulls - s.withoutPacket ||
      (s.withoutPacket === s.pulls && s.packets) ||
      p.field >= s.fields || !Number.isFinite(p.ms) || p.ms < 0 || p.slices > s.slices ||
      p.dmaReady > 254 || p.streamReady > 254 || p.pairedReady > Math.min(p.dmaReady, p.streamReady) ||
      p.frames > Math.min(s.frames, 256) || (p.frames && (!p.slices || p.dmaPublished < 2 || p.streamPublished < 2)) ||
      !reads(s.dma, s.allDma) || !reads(s.stream, s.allStream))
    throw Error('Inconsistent audio service evidence');
}

export async function summarizeDelivery(page, mode) {
  const summary = await page.evaluate(() => {
    const analyze = window.analyzeDelivery;
    delete window.analyzeDelivery;
    return analyze();
  });
  if (requests.has(mode)) {
    // Only read the worker after the timed windows, never during restore.
    const service = await page.evaluate(readService);
    checkService(service, mode);
    summary.service = service;
  }
  return summary;
}
