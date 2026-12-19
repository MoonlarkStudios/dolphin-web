import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, delimiter } from 'node:path';
import { source, config, browserMemory } from './check-dolphin.mjs';
import { configureGameSettings } from './game-settings.mjs';
import { browserProbeNames, probeSetFile, publishBrowserEngine } from './browser-engine.mjs';

const root = process.cwd();
const [mode, ...names] = process.argv.slice(2);
const dispatch = mode === '--browser-dispatch';
const configureOnly = mode === '--configure-probes';
const probe = dispatch || mode === '--browser-probe';
const browser = probe || mode === '--browser';
if ((mode && !browser && !configureOnly) || (!dispatch && names.length)) throw Error('Unexpected build mode');
const variants = dispatch ? browserProbeNames(names) : [];
const dir = resolve('libretro-build');
const tree = resolve(dir, 'cmake');
const output = resolve(dir, 'link');
const runtime = resolve(dir, 'runtime');
const jobs = process.env.JOBS || '6';
if (!/^[1-9]\d*$/.test(jobs)) throw Error('Expected a positive job count.');
mkdirSync(output, {recursive:true});
const [cmake, ...args] = config.cmakeArgs;
const em = resolve(process.env.WASM_TOOLCHAIN_DIR || resolve(source, '.tools'), 'emsdk/upstream/emscripten');
const env = {...process.env, PYTHONDONTWRITEBYTECODE:'1', PATH: [dirname(cmake), em, process.env.PATH].join(delimiter)};
const run = (exe, params) => execFileSync(exe, params, {stdio:'inherit', env});
// Reuse the fork's verified toolchain, game settings filter and Naga archive,
// but never configure or write inside its original CMake tree.
const build = args.indexOf('-B');
if (build < 0 || args[build + 1] !== config.buildDir) throw Error('Unexpected CMake layout');
args[build + 1] = tree;
await configureGameSettings(args, dir, source, config);
// The same CMake cache serves regular builds and comparisons. Select the
// target set explicitly so a previous invocation cannot opt a player in.
args.push('-DDOLPHIN_WASM_OUTPUT_DIR=' + output,
  '-DDOLPHIN_WEB_BUILD_PROBES=' + (probe || configureOnly ? 'ON' : 'OFF'),
  '-DRETRO_ROOT=' + root, '-DCMAKE_PROJECT_INCLUDE=' + resolve('libretro/target.cmake'));
// The command stream is shared by all locally linked hosts.
run('python3', ['-B', 'scripts/stage_sources.py', 'guest']);
run(resolve(em, 'emcmake'), [cmake, ...args]);
if (configureOnly) process.exit(0);
if (browser) {
  // Link one LTO executable at a time. Keep the ordinary player out of the experiment.
  const hashes = new Set();
  const manifests = {};
  for (const name of [undefined, ...variants]) {
    const target = probe ? 'dolphin_browser_' + (name ?? 'probe') : 'dolphin_browser';
    run(cmake, ['--build', tree, '--target', target, '--parallel', jobs]);
    const manifest = publishBrowserEngine(probe, browserMemory, name);
    if (hashes.has(manifest.wasm)) throw Error('Repeated WASM binary for ' + target);
    hashes.add(manifest.wasm);
    manifests[name ?? 'baseline'] = manifest;
  }
  if (dispatch) writeFileSync(probeSetFile, JSON.stringify(manifests));
  process.exit(0);
}
run(cmake, ['--build', tree, '--target', 'dolphin_web_core', '--parallel', jobs]);

// Emscripten writes an intermediate WASM before it finishes binding the JS.
// Expose a pair for the browser only after the final link has succeeded.
mkdirSync(runtime, {recursive: true});
for (const name of ['dolphin_libretro.js', 'dolphin_libretro.wasm']) {
  copyFileSync(resolve(output, name), resolve(runtime, name));
}
