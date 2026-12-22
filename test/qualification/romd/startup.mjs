// SPDX-License-Identifier: GPL-2.0-or-later
// Cold startup only. Never create a slot, restore, mark execution or score
// an ordinary fallback as a successful direct compiler comparison.
import {setTimeout as wait} from 'node:timers/promises';
import {launchStatus,verifyStatus} from './launch-status.mjs';
import {openRomd} from './session.mjs';

function matches({identity,variant,version,diagnostics,origin}) {
  const meta = document.querySelector('meta[name="romd-dolphin"]');
  const path = variant === 'release' ? '/dolphin/'+version+'/' : '/dolphin/lab/'+identity+'/';
  if (location.origin !== origin || window === window.top) return false;
  return window.crossOriginIsolated && meta?.content === [variant,version,identity,+diagnostics].join(':') &&
    new URL(window.EJS_pathtodata,location.origin).href === location.origin+path+'data/';
}

// Query the translator only after a normal UI pause. Return the
// recognized ABI pair or an enum, never raw heap contents or addresses.
function compilerMode() {
  const c = window.EJS_emulator.Module;
  if (!window.EJS_emulator.paused || !c._DolphinWeb_AotKeyParts ||
      !c._DolphinWeb_AotLayoutHash) return 'unknown';
  const ptr = c._malloc(8) >>> 0;
  if (!ptr) return 'unknown';
  try {
    c._DolphinWeb_AotKeyParts(ptr);
    const [version,mask] = new Uint32Array(c.HEAPU8.buffer,ptr,2);
    const layout = c._DolphinWeb_AotLayoutHash() >>> 0;
    if (version !== 0x72c00025) return 'other-version';
    if (mask === 0x48270000 && layout === 0x225b3795) return 'ordinary';
    if (mask === 0xc8270000 && layout === 0x9ad4b883) return 'fprf';
    return 'other-layout';
  } finally {
    c._free(ptr);
  }
}

export async function startup(page,origin,{root,identity,variant,version,diagnostics,direct}) {
  const session = await openRomd(page,{root,titleId:process.env.QUAL_TITLE,
    demoRoot:process.env.QUAL_DEMO,diagnostics,startup:true});
  const {frame} = session;
  const verify = async () => {
    if (!await frame.evaluate(matches,{origin,identity,variant,version,diagnostics}))
      throw Error('Unexpected mounted runtime');
  };
  let stage = 'identity';
  try {
    await verify();
    stage = 'preparation';
    const start = performance.now();
    const sample = async () => verifyStatus(await frame.evaluate(launchStatus,direct));
    let before = await sample();
    while (['preparing','missing'].includes(before.regionState) && performance.now()-start < 145000) {
      await wait(500);
      before = await sample();
    }
    const sampled = performance.now();
    await wait(3000);
    const after = await sample();
    const elapsedMs = performance.now()-sampled;
    stage = 'identity';
    await verify();
    stage = 'mode';
    await session.pause();
    const mode = await frame.evaluate(compilerMode);
    if (!['unknown','ordinary','fprf','other-version','other-layout'].includes(mode))
      throw Error('Unexpected compiler mode');
    return {mode,before,after,elapsedMs};
  } catch {
    throw Error('Qualification failed at startup '+stage);
  } finally {
    await session.quit({save:false});
  }
}
