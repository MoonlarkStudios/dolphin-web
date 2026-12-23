// SPDX-License-Identifier: GPL-2.0-or-later
// One layout for the writer, release checks and the local playback harness.
// File names are relative to the package. Only runtime files become routes.
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

export const version = '4.2.3-24';
export const core = 'data/cores/dolphin-thread-wasm.data';
// A pair of equally incomplete builds must not qualify as a release.
export const requiredRuntime = Object.freeze([
  core, 'disc.js', 'data/loader.js', 'data/src/emulator.js', 'data/src/GameManager.js',
  'data/src/compression.js', 'data/src/nipplejs.js', 'data/cores/reports/dolphin.json',
  ...['host.js', 'devices/aot-assembler-worker.js', 'devices/aot-compiler-worker.js',
    'devices/aot-orchestrator.js', 'devices/aot-plan-worker.js',
    'compiler/index.js', 'compiler/batch.js', 'compiler/direct/index.js', 'compiler/direct/emit.js',
    'compiler/region-worker.wasm', 'compiler/paired-worker.wasm',
    'replay.js', 'relaxed-madd-probe.js', 'mounted-regions.js', 'region-volume.js', 'region-store.js', 'region-store-worker.js', 'translation-pacing.js',
    'region-planner.js', 'regions.js', 'region-queue.js', 'region-warmup.js', 'region-compiler.js', 'region-session.js', 'region-policy.wasm']
    .map(file => 'data/cores/dolphin-webgpu/' + file)
]);
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function fileKind(name) {
  if (name === 'sources.json' || /^licenses\/[a-z0-9-]+\.txt$/.test(name)) return 'metadata';
  if (name === 'disc.js' || (/^data\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|json|data|wasm)$/.test(name) &&
      !name.split('/').some(part => part === '.' || part === '..'))) return 'runtime';
  throw Error('Invalid bundle route');
}

export function regularFile(path) {
  if (realpathSync(dirname(path)) !== resolve(dirname(path)) || !lstatSync(path).isFile())
    throw Error('Expected a regular release input without symlinks');
}

export function readAsset(source) {
  if (Buffer.isBuffer(source)) return source;
  regularFile(source);
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw Error('Expected a regular release input');
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// This is a consistency check for local builds. Consumers independently pin
// the manifest digest before trusting a package.
export function verifyPackage(directory) {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) throw Error('Expected a release directory');
  const manifest = readAsset(join(root, 'manifest.json'));
  const {version:actual, files} = JSON.parse(manifest);
  if (actual !== version || !files?.[core]) throw Error('Expected optimized EmulatorJS ' + version);
  const routes = new Map();
  for (const [name, hash] of Object.entries(files)) {
    const kind = fileKind(name);
    const path = join(root, name);
    if (digest(readAsset(path)) !== hash) throw Error('Bundle checksum mismatch');
    if (kind === 'runtime') routes.set('/' + name, path);
  }
  if (!Object.hasOwn(files, 'sources.json') || !Object.keys(files).some(name => name.startsWith('licenses/')))
    throw Error('Missing release provenance or license notices');
  const {licenses} = JSON.parse(readAsset(join(root,'sources.json')));
  const notices = Object.keys(files).filter(name => name.startsWith('licenses/')).sort();
  if (!Array.isArray(licenses) || licenses.length !== notices.length ||
      notices.some((name,i) => licenses[i] !== name || !readAsset(join(root,name)).length))
    throw Error('Mismatched license notices');
  for (const name of requiredRuntime)
    if (!routes.has('/' + name)) throw Error('Missing runtime asset ' + name);
  return {routes, version, manifestSha256:digest(manifest)};
}
