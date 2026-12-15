import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { revision, dolphinRevision } from './runtime.mjs';

export const source = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin');
const file = resolve(source, 'build/repro', process.platform + '-' + process.arch,
  'dolphin-wasm/wasm-dolphin-configure.json');
const header = resolve('vendor/libretro-common/include/libretro.h');
const hash = data => createHash('sha256').update(data).digest('hex');
if (!existsSync(header) || hash(readFileSync(header)) !== '469b0fbe2919ca9f5372b48a94ff8af51f70ee00c364798ec70670ecf6b7f9da') {
  throw Error('Missing or incorrect libretro.h. See libretro/README.md.');
}
if (!existsSync(file)) throw Error('Build the pinned Dolphin fork from source first.');
export const config = JSON.parse(readFileSync(file));
function commit(path) {
  return execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
}
if (commit(source) !== revision || config.sourceDir !== resolve(source, 'vendor/dolphin') ||
    commit(config.sourceDir) !== dolphinRevision) {
  throw Error('Source does not match the pinned browser build.');
}
if (execFileSync('git', ['-C', source, 'status', '--porcelain', '--untracked-files=no']).length)
  throw Error('Unexpected tracked changes to the pinned browser port.');
// The nested Dolphin checkout intentionally contains the port's patches.
// Check the content of that snapshot, including its nested dependencies.
const {verifyVendorSnapshotCheckout, parseWasmMemoryImports, CORE_ABI_PATH} =
  await import(pathToFileURL(resolve(source, 'tools/dolphin-provenance.mjs')));
verifyVendorSnapshotCheckout(config.sourceDir, source);

export function browserMemory(wasm) {
  const {memoryContract} = JSON.parse(readFileSync(resolve(source, CORE_ABI_PATH)));
  return {imports:parseWasmMemoryImports(wasm), pages:memoryContract.wrapperDynamicJitPages};
}
