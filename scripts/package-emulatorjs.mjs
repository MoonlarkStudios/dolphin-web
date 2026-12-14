import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, renameSync, rmdirSync } from 'node:fs';
import { resolve } from 'node:path';

const out = resolve('emulatorjs-build');
const files = ['dolphin_libretro.js', 'dolphin_libretro.wasm', 'core.json', 'build.json', 'license.txt'];
copyFileSync('emulatorjs/core.json', resolve(out,'core.json'));
copyFileSync('vendor/ejs-build/build.json', resolve(out,'build.json'));
copyFileSync(resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin', 'LICENSE'), resolve(out,'license.txt'));
const core = JSON.parse(readFileSync('emulatorjs/core.json'));
const temp = mkdtempSync(resolve(out,'archive-'));
const archive = 'dolphin-thread-wasm.data';
execFileSync('7z', ['a','-t7z','-mx=1',resolve(temp,archive), ...files], {cwd:out,stdio:'inherit'});
renameSync(resolve(temp,archive),resolve(out,archive));
rmdirSync(temp);
writeFileSync(resolve(out,'report.json'),JSON.stringify({...core,buildStart:Date.now()}));
