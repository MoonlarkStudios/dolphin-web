// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {read} from './host-sources.mjs';

// The pinned translator owns the borrowed buffer until its next core call.
// Bind the packet while the primary result and plan are still paired.
export function withDirectCapture(source) {
  const anchor = '  return { entry: f.entry, fragment: { entry, entries, code: m.HEAPU8.slice(at, at + codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
  const parts = source.toString().split(anchor);
  if (parts.length !== 2) throw Error('Unexpected pinned region translator');
  return Buffer.from(parts.join(anchor.replace('return ', 'const result = ') +
    '\n  m.dolphinCaptureDirect?.(m, f, result.fragment, at + 4 * Math.ceil(codeLength / 4));\n  return result;'));
}

function addCompiler(assets) {
  const hashes = {};
  for (const name of ['region','paired']) {
    const bytes = readFileSync('compiler/target/wasm32-unknown-unknown/release/' + name + '_worker.wasm');
    if (!WebAssembly.validate(bytes)) throw Error('Invalid compiler worker');
    hashes[name] = createHash('sha256').update(bytes).digest('hex');
    assets.set('compiler/' + name + '-worker.wasm',bytes);
  }
  for (const name of ['batch.js','direct/index.js','direct/emit.js'])
    assets.set('compiler/' + name,readFileSync('browser/compiler/' + name));
  const parts = readFileSync('browser/compiler/index.js','utf8').split('/* worker digests */ {}');
  if (parts.length !== 2) throw Error('Unexpected compiler entry');
  assets.set('compiler/index.js',Buffer.from(parts.join(JSON.stringify(hashes))));
}

// Code generation depends on the linked core and every script or compiler
// beside it. A changed byte in any of them retires all saved modules.
function identifyStore(assets) {
  const hash = createHash('sha256').update(readFileSync('emulatorjs-build/dolphin_libretro.wasm'));
  for (const name of [...assets.keys()].sort()) {
    const bytes = assets.get(name);
    hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  const parts = assets.get('region-store.js').toString().split("/* region build */ ''");
  if (parts.length !== 2) throw Error('Unexpected region store');
  assets.set('region-store.js',Buffer.from(parts.join("'" + hash.digest('hex') + "'")));
}

// The regular worker has the same translator, policy, guards, and binary
// queue as the direct reference. Never include the reference engine itself.
export function regionAssets() {
  const assets = new Map();
  for (const name of ['regions.js', 'region-session.js', 'region-queue.js', 'region-warmup.js', 'region-compiler.js'])
    assets.set(name, readFileSync('browser/' + name));
  for (const name of ['mounted-regions.js','region-volume.js','region-planner.js','region-store.js','region-store-worker.js','translation-pacing.js'])
    assets.set(name, readFileSync('emulatorjs/' + name));
  assets.set('region-policy.wasm',
    readFileSync('compiler/target/wasm32-unknown-unknown/release/region_policy.wasm'));
  addCompiler(assets);
  const planner = readFileSync('browser/region-devices.txt', 'utf8').trim().split(/\r?\n/);
  for (const name of [...planner, 'aot-cache.js', 'aot-assembler-worker.js', 'aot-compiler-worker.js', 'dol.js', 'incremental-sha256.js',
    'jit-cache-identity.js', 'prebuilt-jit-cache-format.js', 'remote-disc.js', 'wasm-feature-probe.js']) {
    if (!/^[a-z0-9-]+\.js$/.test(name)) throw Error('Invalid planner dependency');
    // Reconstruct the assembler independently when checking the bundle.
    // Never use the staged file as its own expected value.
    const bytes = name === 'aot-region-module.js' ?
      execFileSync('python3', ['-B','scripts/stage_sources.py','replay','--emit',name]) : read('src/' + name);
    assets.set('devices/' + name, name === 'aot-orchestrator.js' ? withDirectCapture(bytes) : bytes);
  }
  identifyStore(assets);
  return assets;
}
