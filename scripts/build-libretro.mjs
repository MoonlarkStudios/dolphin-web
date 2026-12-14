import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, delimiter } from 'node:path';
import { revision } from './runtime.mjs';

const root = process.cwd();
const source = resolve(process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin');
const dir = resolve('libretro-build');
const tree = resolve(dir, 'cmake');
const output = resolve(dir, 'link');
const runtime = resolve(dir, 'runtime');
const file = resolve(source, 'build/repro', process.platform + '-' + process.arch,
  'dolphin-wasm/wasm-dolphin-configure.json');
const header = resolve('vendor/libretro-common/include/libretro.h');
const hash = data => createHash('sha256').update(data).digest('hex');
if (!existsSync(header) || hash(readFileSync(header)) !== '469b0fbe2919ca9f5372b48a94ff8af51f70ee00c364798ec70670ecf6b7f9da') {
  throw Error('Missing or incorrect libretro.h. See libretro/README.md.');
}
if (!existsSync(file)) throw Error('Build the pinned Dolphin fork from source first.');
const config = JSON.parse(readFileSync(file));
function commit(path) {
  return execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim();
}
if (commit(source) !== revision || config.sourceDir !== resolve(source, 'vendor/dolphin') ||
    commit(config.sourceDir) !== 'e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1') {
  throw Error('Source does not match the pinned browser build.');
}
const jobs = process.env.JOBS || '6';
if (!/^[1-9]\d*$/.test(jobs)) throw Error('Expected a positive job count.');
mkdirSync(output, {recursive:true});
const [cmake, ...args] = config.cmakeArgs;
const em = resolve(process.env.WASM_TOOLCHAIN_DIR || resolve(source, '.tools'), 'emsdk/upstream/emscripten');
const env = {...process.env, PATH: [dirname(cmake), em, process.env.PATH].join(delimiter)};
const run = (exe, params) => execFileSync(exe, params, {stdio:'inherit', env});
// Reuse the fork's verified toolchain, filtered game settings and Naga archive,
// but never configure or write inside its original CMake tree.
const build = args.indexOf('-B');
if (build < 0 || args[build + 1] !== config.buildDir) throw Error('Unexpected CMake layout');
args[build + 1] = tree;
args.push('-DDOLPHIN_WASM_OUTPUT_DIR=' + output,
  '-DRETRO_ROOT=' + root, '-DCMAKE_PROJECT_INCLUDE=' + resolve('libretro/target.cmake'));
run(resolve(em, 'emcmake'), [cmake, ...args]);
run(cmake, ['--build', tree, '--target', 'dolphin_web_core', '--parallel', jobs]);

// Emscripten writes an intermediate WASM before it finishes binding the JS.
// Expose a pair for the browser only after the final link has succeeded.
mkdirSync(runtime, {recursive: true});
for (const name of ['dolphin_libretro.js', 'dolphin_libretro.wasm']) {
  copyFileSync(resolve(output, name), resolve(runtime, name));
}
