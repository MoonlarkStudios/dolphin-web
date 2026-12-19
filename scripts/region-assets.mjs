// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {read} from './host-sources.mjs';

// The regular worker has the same translator, policy, guards, and binary
// queue as the direct reference. Never include the reference engine itself.
export function regionAssets() {
  const assets = new Map();
  for (const name of ['regions.js', 'region-session.js', 'region-queue.js', 'region-warmup.js', 'region-compiler.js'])
    assets.set(name, readFileSync('browser/' + name));
  for (const name of ['mounted-regions.js','region-volume.js','region-planner.js','translation-pacing.js'])
    assets.set(name, readFileSync('emulatorjs/' + name));
  assets.set('region-policy.wasm',
    readFileSync('compiler/target/wasm32-unknown-unknown/release/region_policy.wasm'));
  const planner = readFileSync('browser/region-devices.txt', 'utf8').trim().split(/\r?\n/);
  for (const name of [...planner, 'aot-cache.js', 'aot-assembler-worker.js', 'aot-compiler-worker.js', 'dol.js', 'incremental-sha256.js',
    'jit-cache-identity.js', 'prebuilt-jit-cache-format.js', 'remote-disc.js', 'wasm-feature-probe.js']) {
    if (!/^[a-z0-9-]+\.js$/.test(name)) throw Error('Invalid planner dependency');
    assets.set('devices/' + name, read('src/' + name));
  }
  return assets;
}
