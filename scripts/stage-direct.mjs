import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {read} from './host-sources.mjs';
import {stageReplay} from './stage-replay.mjs';
import {browserEngine} from './browser-engine.mjs';

const {js, wasm} = browserEngine(false);
const regions = process.argv.includes('--regions');
const out = regions ? 'libretro-build/host-regions' : 'libretro-build/host';
const devices = join(out, 'devices');
mkdirSync(devices, {recursive:true});
const files = ['devices/host.js', 'devices/replay.js'];
function write(name, bytes) {
  writeFileSync(join(out, name), bytes);
  files.push(name);
}

// Only the pinned replay module's static imports and explicit device entry
// points. Keep the original disc host and its WASM out of this directory.
const list = name => readFileSync('browser/' + name, 'utf8').trim().split(/\r?\n/);
for (const name of [...list('devices.txt'), ...(regions ? list('region-devices.txt') : [])]) {
  if (!/^[a-z0-9-]+\.js$/.test(name) || ['core-host.js','upstream-discio-worker.js'].includes(name))
    throw Error('Unexpected browser dependency ' + name);
  write('devices/' + name, read('src/' + name));
}
stageReplay(devices);
if (regions) {
  for (const name of ['regions.js', 'region-session.js', 'region-queue.js', 'region-warmup.js', 'region-compiler.js']) write(name, readFileSync('browser/' + name));
  write('region-policy.wasm', readFileSync('compiler/target/wasm32-unknown-unknown/release/region_policy.wasm'));
}
write('region-build.js', regions ? "export {beginRegions} from './regions.js';\n" : 'export const beginRegions = null;\n');
for (const name of ['index.js', 'disc.js', 'session.js']) write(name, readFileSync('dist/' + name));
for (const name of ['frame.js', 'worker.js', 'control.js', 'runtime.js', 'storage.js', 'checkpoint.js'])
  write(name, readFileSync('browser/' + name));
write('frame.html', readFileSync('src/frame.html'));
write('engine.js', js);
write('engine.wasm', wasm);
write('DOLPHIN-LICENSE', read('LICENSE'));
writeFileSync(join(out, 'files.json'), JSON.stringify(files));
