// SPDX-License-Identifier: GPL-2.0-or-later
// Package only an optional test worker. Never write the regular archive,
// release receipt or manifest.
import {copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {digest} from '../scripts/player-package.mjs';
import {archiveCore} from '../scripts/core-archive.mjs';
import {inspectBindings, inspectRetroArch} from '../scripts/emulatorjs.mjs';

export async function packageWorker(dir, required) {
  const archive = dir + '/dolphin-thread-wasm.data';
  const js = readFileSync(dir + '/dolphin_libretro.js', 'utf8');
  const wasm = await WebAssembly.compile(readFileSync(dir + '/dolphin_libretro.wasm'));
  const service = required.includes('DolphinGuestService');
  const {emulatorJsMissing} = inspectBindings(wasm, js, required, service);
  if (emulatorJsMissing.length) throw Error('Missing probe bindings: ' + emulatorJsMissing.join(', '));
  for (const file of ['core.json','build.json','license.txt'])
    copyFileSync('emulatorjs-build/' + file, dir + '/' + file);
  const scratch = mkdtempSync(dir + '/package-');
  try {
    const candidate = scratch + '/dolphin-thread-wasm.data';
    archiveCore(dir, candidate);
    await inspectRetroArch(candidate, dir, service);
    // A probe has its own function indices. Bind its symbol map to this archive.
    const receipt = {archive:digest(readFileSync(candidate)),
      symbols:digest(readFileSync(dir + '/dolphin_libretro.js.symbols'))};
    writeFileSync(scratch + '/worker.json', JSON.stringify(receipt) + '\n');
    renameSync(candidate, archive);
    renameSync(scratch + '/worker.json', dir + '/worker.json');
  } finally {
    rmSync(scratch, {recursive:true, force:true});
  }
}
