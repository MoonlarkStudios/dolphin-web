// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {checkStagedTimer} from '../scripts/browser-engine.mjs';
import {emulatorDemoRoutes} from '../scripts/serve-emulatorjs.mjs';
import {serveFiles} from '../scripts/serve.mjs';

// The planner creates a module worker, so serve its imports from loopback.
// No test archive or engine is exposed by either demo server.
export function serveWorkerRegions() {
  checkStagedTimer(undefined, true);
  const routes = emulatorDemoRoutes();
  const host = 'libretro-build/host-regions/';
  for (const file of JSON.parse(readFileSync(host + 'files.json'))) {
    if (/^(?:region-policy\.wasm|region(?:s|-session|-queue)\.js|devices\/[a-z0-9-]+\.js)$/.test(file))
      routes.set('/player/' + file, host + file);
  }
  return serveFiles(routes, 0, {blobScripts:true});
}

// Preparation begins once the frontend has completed boot. The script
// owns the test session exclusively and waits for ready before restore.
// Installation and revalidation run on the guest CPU, as in the direct host.
export async function prepareWorkerRegions() {
  const {beginRegions} = await import('/player/regions.js');
  const file = document.querySelector('footer input[type=file]').files[0];
  const core = window.EJS_emulator.Module;
  const session = beginRegions(core, file, () => false);
  window.scene.regions = session.metrics;
  const close = window.scene.close;
  window.scene.close = () => {
    session.close();
    close();
  };
}

// Observe the browser's output window, including restore warmup. Presentation
// timestamps and OpenAL's schedule are separate from the guest VI clock.
export function observeWorkerOutput() {
  const start = window.scene.startProfile;
  window.scene.startProfile = () => {
    const {presentation} = window.EJS_emulator.Module;
    const finishAudio = window.beginAudioAudit();
    const frames = [];
    const stop = presentation.observe((kind, at) => frames.push({kind, at}));
    const now = () => performance.timeOrigin + performance.now();
    const from = now();
    const profile = start();
    return {
      async stop() {
        try {
          const to = now();
          const audio = finishAudio();
          const report = profile.stop();
          await presentation.flush();
          return {...report, audio, presentation:{from, to, frames}};
        } finally {
          stop();
        }
      }
    };
  };
}
