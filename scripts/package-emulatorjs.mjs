import { archiveCore } from './core-archive.mjs';
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspectRetroArch } from './emulatorjs.mjs';
import { createHash } from 'node:crypto';
import { standaloneFiles, standaloneVariants, workerRegions } from './guest-variants.mjs';

const guest = process.argv.includes('--guest-profile');
const direct = process.argv.includes('--direct-lab');
if (direct && process.argv.length !== 3) throw Error('Expected a dedicated lab link');
const dispatch = process.argv.includes('--dispatch');
const hosts = process.argv.includes('--hosts');
const probes = ['service', 'gpr', 'analysis'].filter(name => process.argv.includes('--' + name));
if (probes.length && !(guest && hosts))
  throw Error('--' + probes[0] + ' requires --guest-profile --hosts');
const standalone = [''];
for (const {build, folder} of standaloneVariants.values()) {
  if (!process.argv.includes('--' + build)) continue;
  if (!guest) throw Error('--' + build + ' requires --guest-profile');
  standalone.push(folder);
}
if (dispatch && !guest) throw Error('--dispatch requires --guest-profile');
const root = resolve('emulatorjs-build', guest ? 'guest' : direct ? 'direct' : '.');
const archive = 'dolphin-thread-wasm.data';

async function packageCore(folder) {
  const out = resolve(root, folder);
  copyFileSync('emulatorjs/core.json', resolve(out,'core.json'));
  copyFileSync('vendor/ejs-build/build.json', resolve(out,'build.json'));
  copyFileSync(resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'LICENSE'), resolve(out,'license.txt'));
  const core = JSON.parse(readFileSync('emulatorjs/core.json'));
  const temp = mkdtempSync(resolve(out,'archive-'));
  try {
    const staged = resolve(temp, archive);
    const buildStart = archiveCore(out, staged);
    await inspectRetroArch(staged, out, folder === 'region-service/', !guest, folder === 'region-analysis/');
    renameSync(staged,resolve(out,archive));
    writeFileSync(resolve(out,'report.json'), JSON.stringify({...core, buildStart}));
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
}

const folders = dispatch ? ['', 'direct/', 'transitions/'] : [''];
if (hosts) {
  if (!guest) throw Error('--hosts requires --guest-profile');
  folders.push(...workerRegions.map(name => name + '/'));
}
for (const probe of probes) folders.push('region-' + probe + '/');
for (const folder of folders) await packageCore(folder);
if (guest) {
  // The guest runner reads the linker's map locally. Never ship it to the browser.
  const artifacts = standalone.flatMap(folder => standaloneFiles.map(file => folder + file));
  for (const folder of folders) artifacts.push(folder + archive, folder + 'dolphin_libretro.js.symbols');
  writeFileSync(resolve(root, 'digests.json'), JSON.stringify(Object.fromEntries(artifacts.map(name =>
    [name, createHash('sha256').update(readFileSync(resolve(root, name))).digest('hex')]))));
}
