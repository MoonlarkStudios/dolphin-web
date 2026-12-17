// SPDX-License-Identifier: GPL-2.0-or-later
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

// EmulatorJS uses buildStart only as a nonzero cache key. Derive it from
// the archive, including the build inputs and excluding local file times.
export function archiveCore(directory, destination) {
  const files = ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt'];
  const scratch = mkdtempSync(join(dirname(destination), 'inputs-'));
  try {
    const roots = [process.cwd(), process.env.HOME, process.env.DOLPHIN_SOURCE]
      .filter(path => path?.startsWith('/') && path.length > 1);
    for (const file of files) {
      const body = readFileSync(join(directory, file));
      if (roots.some(root => body.includes(root + '/'))) throw Error('Local path in ' + file);
      const target = join(scratch, file);
      writeFileSync(target, body, {flag:'wx'});
      // The Linux archiver also records executable bits and the build umask.
      chmodSync(target, 0o644);
    }
    execFileSync('7z', ['a', '-t7z', '-mx=1', '-mmt=1', '-mtm=off', '-mtc=off', '-mta=off',
      resolve(destination), ...files], {cwd:scratch});
  } finally {
    rmSync(scratch, {recursive:true, force:true});
  }
  return 1 + createHash('sha256').update(readFileSync(destination)).digest().readUIntBE(0, 6);
}
