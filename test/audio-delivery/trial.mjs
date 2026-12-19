// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {core, digest} from '../../scripts/player-package.mjs';

// Swap one verified response in memory. No experiment files enter the release.
export function deliveryTrial(routes) {
  const directory = 'libretro-build/audio-production/';
  const archive = readFileSync(directory + 'dolphin-thread-wasm.data');
  const probeArchiveSha256 = digest(archive);
  if (JSON.parse(readFileSync(directory + 'worker.json')).archive !== probeArchiveSha256)
    throw Error('Mismatched audio probe archive');
  for (const file of ['capture', 'report', 'meter', 'processor', 'production', 'ring', 'timeline', 'render-clock'])
    routes.set('/delivery/' + file + '.js', 'test/audio-delivery/' + file + '.js');
  return {probeArchiveSha256, transform:(route, body) => route === '/' + core ? archive : body};
}

export async function armDelivery(page) {
  return page.evaluate(async () => {
    const start = performance.now();
    const {capture} = await import('/delivery/capture.js');
    window.finishDelivery = await capture(window.EJS_emulator.Module);
    return performance.now() - start;
  });
}

export function detachDelivery(page, seconds) {
  return page.evaluate(duration => {
    const start = performance.now();
    window.analyzeDelivery = window.finishDelivery(duration);
    delete window.finishDelivery;
    return performance.now() - start;
  }, seconds);
}

export function summarizeDelivery(page) {
  return page.evaluate(() => {
    const analyze = window.analyzeDelivery;
    delete window.analyzeDelivery;
    return analyze();
  });
}
