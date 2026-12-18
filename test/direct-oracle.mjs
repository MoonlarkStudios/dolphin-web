// SPDX-License-Identifier: GPL-2.0-or-later
import {mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {browserDirectory, browserEngine} from '../scripts/browser-engine.mjs';

export async function loadDirectOracle(candidate, load) {
  // The oracle requires standalone filenames. Resolve the real JS module
  // so Emscripten pthreads can still find engine.js beside it.
  browserEngine(true, candidate);
  const sourceDir = browserDirectory(true, candidate);
  const dir = mkdtempSync('libretro-build/oracle-');
  try {
    for (const ext of ['js', 'wasm'])
      symlinkSync(resolve(sourceDir, 'engine.' + ext), dir + '/dolphin-core-upstream.' + ext);
    return await load(pathToFileURL(dir + '/'));
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}
