import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspectRetroArch } from './emulatorjs.mjs';
import { createHash } from 'node:crypto';

const guest = process.argv.includes('--guest-profile');
const out = resolve('emulatorjs-build', guest ? 'guest' : '.');
const files = ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt'];
copyFileSync('emulatorjs/core.json', resolve(out,'core.json'));
copyFileSync('vendor/ejs-build/build.json', resolve(out,'build.json'));
copyFileSync(resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'LICENSE'), resolve(out,'license.txt'));
const core = JSON.parse(readFileSync('emulatorjs/core.json'));
const temp = mkdtempSync(resolve(out,'archive-'));
const archive = 'dolphin-thread-wasm.data';
try {
  const staged = resolve(temp, archive);
  execFileSync('7z', ['a','-t7z','-mx=1',staged, ...files], {cwd:out,stdio:'inherit'});
  await inspectRetroArch(staged, out);
  renameSync(staged,resolve(out,archive));
} finally {
  rmSync(temp, {recursive:true, force:true});
}
writeFileSync(resolve(out,'report.json'),JSON.stringify({...core,buildStart:Date.now()}));
if (guest) {
  // The guest runner reads the linker's map locally. Never ship it to the browser.
  const artifacts = [archive, 'dolphin_libretro.js.symbols', 'dolphin-core-upstream.js', 'dolphin-core-upstream.wasm'];
  writeFileSync(resolve(out, 'digests.json'), JSON.stringify(Object.fromEntries(artifacts.map(name =>
    [name, createHash('sha256').update(readFileSync(resolve(out, name))).digest('hex')]))));
}
