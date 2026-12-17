import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspectRetroArch } from './emulatorjs.mjs';
import { createHash } from 'node:crypto';
import { standaloneFiles, standaloneVariants, workerRegions } from './guest-variants.mjs';

const guest = process.argv.includes('--guest-profile');
const dispatch = process.argv.includes('--dispatch');
const service = process.argv.includes('--service');
if (service && !(guest && process.argv.includes('--hosts')))
  throw Error('--service requires --guest-profile --hosts');
const standalone = [''];
for (const {build, folder} of standaloneVariants.values()) {
  if (!process.argv.includes('--' + build)) continue;
  if (!guest) throw Error('--' + build + ' requires --guest-profile');
  standalone.push(folder);
}
if (dispatch && !guest) throw Error('--dispatch requires --guest-profile');
const root = resolve('emulatorjs-build', guest ? 'guest' : '.');
const archive = 'dolphin-thread-wasm.data';

async function packageCore(out, serviceProbe) {
  const files = ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt'];
  copyFileSync('emulatorjs/core.json', resolve(out,'core.json'));
  copyFileSync('vendor/ejs-build/build.json', resolve(out,'build.json'));
  copyFileSync(resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'LICENSE'), resolve(out,'license.txt'));
  const core = JSON.parse(readFileSync('emulatorjs/core.json'));
  const temp = mkdtempSync(resolve(out,'archive-'));
  try {
    const staged = resolve(temp, archive);
    execFileSync('7z', ['a','-t7z','-mx=1',staged, ...files], {cwd:out,stdio:'inherit'});
    await inspectRetroArch(staged, out, serviceProbe, !guest);
    renameSync(staged,resolve(out,archive));
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
  writeFileSync(resolve(out,'report.json'),JSON.stringify({...core,buildStart:Date.now()}));
}

const folders = dispatch ? ['', 'direct/', 'transitions/'] : [''];
if (process.argv.includes('--hosts')) {
  if (!guest) throw Error('--hosts requires --guest-profile');
  folders.push(...workerRegions.map(name => name + '/'));
}
if (service) folders.push('region-service/');
for (const folder of folders) await packageCore(resolve(root, folder), folder === 'region-service/');
if (guest) {
  // The guest runner reads the linker's map locally. Never ship it to the browser.
  const artifacts = standalone.flatMap(folder => standaloneFiles.map(file => folder + file));
  for (const folder of folders) artifacts.push(folder + archive, folder + 'dolphin_libretro.js.symbols');
  writeFileSync(resolve(root, 'digests.json'), JSON.stringify(Object.fromEntries(artifacts.map(name =>
    [name, createHash('sha256').update(readFileSync(resolve(root, name))).digest('hex')]))));
}
