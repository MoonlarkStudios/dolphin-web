// SPDX-License-Identifier: GPL-2.0-or-later
// Run separately from playback scores. The CDP profile stays in memory.
import {join} from 'node:path';
import {core,digest,readAsset} from '../../scripts/player-package.mjs';
import {packageCore} from '../../scripts/release-frontend.mjs';
import {parseGuestSymbols} from '../guest-cpu.mjs';
import {cdpDeadline} from '../guest-cdp.mjs';
import {beginGuestCpu} from '../guest-worker.mjs';
import {beginGuestTrace} from '../guest-trace.mjs';
import {transitionSamples} from './transition-samples.mjs';

// Use the five members from one pristine regular link. A symbol map from
// a profiling or experimental build can give unrelated names to indices.
export function linkSymbols(directory,files,expectedMap) {
  const read = name => readAsset(join(directory,name));
  const names = ['dolphin_libretro.js','dolphin_libretro.wasm','core.json','build.json','license.txt'];
  const members = Object.fromEntries(names.map(name => [name,read(name)]));
  const {data,script} = packageCore(members);
  if (digest(data) !== files[core] || digest(script) !== files['data/src/compression.js'])
    throw Error('Different transition core');
  const map = read('dolphin_libretro.js.symbols');
  if (digest(map) !== expectedMap) throw Error('Different transition symbols');
  return {symbols:parseGuestSymbols(map.toString()),mapDigest:expectedMap};
}

// Discover the active worker before restore. Keep discovery and teardown
// outside all four windows so they never extend a steering input.
export async function sampleTransition(frame,link,capture) {
  const page = frame.page();
  const browser = page.context().browser();
  const session = await cdpDeadline(page.context().newCDPSession(page));
  const anchor = name => cdpDeadline(frame.evaluate(name =>
    performance.timeOrigin + performance.mark('dolphin.transition.'+name).startTime,name));
  let stage = 'worker identification';
  try {
    const origin = new URL(frame.url()).origin;
    const stopCpu = await beginGuestCpu(browser,session,link.symbols,'emulatorjs-worker',origin);
    let bounds, marks, cpu, start, finish;
    try {
      stage = 'worker timing marks';
      const stopTrace = await beginGuestTrace(browser);
      try {
        start = await anchor('start');
        stage = 'worker profile replay';
        await capture(interval => {
          if (bounds) throw Error('Duplicate transition profile interval');
          bounds = interval;
        });
        stage = 'worker trace completion';
        finish = await anchor('finish');
      } finally { marks = await stopTrace(); }
      stage = 'worker profile completion';
    } finally { cpu = await stopCpu(); }
    stage = 'worker profile alignment';
    if (!bounds) throw Error('Missing transition profile interval');
    return {mapDigest:link.mapDigest,...transitionSamples(cpu,marks,{start,finish},bounds)};
  } catch {
    throw Error('ROMD qualification failed at ' + stage);
  } finally {
    await cdpDeadline(session.detach());
  }
}
