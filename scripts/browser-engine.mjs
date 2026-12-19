import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';

const bindings = ['ticks', 'init', 'boot', 'id', 'deadline', 'wait', 'pad', 'step', 'drain', 'stop',
  'samples', 'count', 'mix', 'save', 'load'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export const browserVariants = new Map([
  ['block', {mode:8, linked:true}],
  ['exit', {mode:9, linked:true}],
  ['both', {mode:10, linked:true}],
  ['masked', {mode:11, linked:true, build:'guard'}],
  ['lookup', {mode:12, linked:true}],
  ['select', {mode:13, linked:true}],
  ['loads', {mode:14, linked:true}],
  ['frame', {mode:15, linked:true}],
  ['chain', {mode:16, linked:true}],
  ['census', {mode:17, linked:true, diagnostic:true}],
  ['join', {mode:18, linked:true, joined:true}],
  ['entry', {mode:19, linked:true, joined:true}],
  ['regions', {mode:21, linked:true, build:'direct-regions'}],
  ['region-modes', {mode:22, linked:true, build:'direct-regions', modes:true}],
  ['region-fe', {mode:23, linked:true, build:'direct-regions', transitions:true}],
  ['region-audio', {mode:24, linked:true, build:'direct-regions', transitions:true, mixer:true}],
  ['region-msr', {mode:25, linked:true, build:'direct-regions', transitions:true, boundaries:true}],
  ['region-xer', {mode:26, linked:true, build:'direct-regions', transitions:true, boundaries:true}],
  ['region-returns', {mode:27, linked:true, build:'direct-regions', transitions:true, boundaries:true, returns:true}],
  ['region-rfi', {mode:28, linked:true, build:'direct-regions', transitions:true, boundaries:true, rfi:true}],
  ['region-continue', {mode:30, linked:true, build:'direct-regions', transitions:true, boundaries:true, rfi:true, continuation:true}],
  ['region-unmatched', {mode:29, linked:true, build:'direct-regions', transitions:true, boundaries:true, rfi:true, unmatched:true}]
]);

// A compiler oracle has no timed guest mode. Keep it out of the gameplay
// registry while retaining the same build receipts and export checks.
const probeTypes = new Map([...browserVariants, ['region-split', {boundaries:true, rfi:true}]]);

// The builder and differential oracle always include the direct baseline.
// Keep the original dispatch comparison small as more probes are added.
export function browserProbeNames(names) {
  if (!names.length) return ['block', 'exit', 'both'];
  if (new Set(names).size !== names.length || names.some(name => !probeTypes.has(name)))
    throw Error('Expected distinct direct variants from ' + [...probeTypes.keys()].join(', '));
  return names;
}

export function browserDirectory(probe, name) {
  if (name !== undefined && (!probe || !probeTypes.has(name)))
    throw Error('Unknown browser probe variant');
  return 'libretro-build/browser' + (probe ? '-probe' : '') + (name ? '-' + name : '') + '/';
}

// A valid individual binary can be left over from an older, wider build.
// Only compare engines published together by a completed dispatch build.
export const probeSetFile = browserDirectory(true) + 'comparison.json';
export function verifyProbeSet(names, read = readFileSync) {
  const bytes = read(probeSetFile);
  const manifests = JSON.parse(bytes);
  for (const name of [undefined, ...names]) {
    const expected = manifests[name ?? 'baseline'];
    if (!expected || JSON.stringify(expected) !== read(browserDirectory(true, name) + 'engine.json').toString())
      throw Error('Direct probes were not built together. Rebuild the requested variants in one invocation.');
  }
  return bytes;
}

// A probe substitutes the engine only. Stale host scripts could otherwise
// replay the previous timer policy with a newly linked binary.
export const timerScripts = ['worker.js', 'control.js', 'runtime.js', 'frame.js'];
export function checkStagedTimer(read = readFileSync, regions = false) {
  const host = regions ? 'libretro-build/host-regions/' : 'libretro-build/host/';
  for (const name of regions ? [...timerScripts, 'regions.js', 'region-session.js', 'region-queue.js', 'region-warmup.js', 'region-compiler.js'] : timerScripts) {
    if (!read('browser/' + name).equals(read(host + name)))
      throw Error('Stale direct host. Run npm run build:direct before benchmarking.');
  }
  if (regions && read(host + 'region-build.js').toString().trim() !== "export {beginRegions} from './regions.js';")
    throw Error('Stale region entry. Run npm run build:direct-regions.');
  if (regions && !read(host + 'region-policy.wasm').equals(
    read('compiler/target/wasm32-unknown-unknown/release/region_policy.wasm')))
    throw Error('Stale region policy. Run npm run build:direct-regions.');
}

// Dynamically generated PPC blocks import the same fixed-size shared memory.
// Ignore the minified module and field names, which can change at link time.
export function checkBrowserMemory({imports, pages}) {
  const [memory] = imports;
  if (imports.length !== 1 || pages.length !== 1 || !Number.isSafeInteger(pages[0]) ||
      pages[0] <= 0 || memory.minimum !== pages[0] || memory.maximum !== pages[0] ||
      memory.shared !== true || memory.memory64 !== false)
    throw Error('Browser memory does not match the pinned JIT');
}

// Never stage a half-linked engine or substitute the instrumented build for
// the standalone player. A probe's symbol indices belong to that exact link.
function linkedEngine(probe, name) {
  const directory = browserDirectory(probe, name);
  const read = ext => readFileSync(directory + 'engine.' + ext);
  const js = read('js'), wasm = read('wasm');
  const names = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).map(e => e.name);
  if (['browser_audio_counter','browser_audio_depth'].some(key => names.includes(key) !== (name === 'region-audio')) ||
      names.includes('DolphinGuestPageTablePending') !== Boolean(probeTypes.get(name)?.boundaries) ||
      ['DolphinGuestRfiState','DolphinGuestRfiMemory','DolphinGuestRfiSnapshot']
        .some(key => names.includes(key) !== Boolean(probeTypes.get(name)?.rfi)) ||
      ['DolphinGuestChainForTest','DolphinGuestGatherReset','DolphinGuestGatherCount','DolphinGuestGatherPointer']
        .some(key => names.includes(key) !== (name === 'region-continue' || name === 'region-split')) ||
      names.includes('DolphinWeb_AotTranslateSplitForTest') !== (name === 'region-split') ||
      names.includes('DolphinGuestUnmatchedSnapshot') !== (name === 'region-unmatched') ||
      names.includes('DolphinGuestReturnSnapshot') !== (name === 'region-returns') ||
      names.some(name => name.startsWith('retro_')) ||
      bindings.some(name => !names.includes('browser_' + name)))
    throw Error('Wrong browser engine exports');
  for (const mark of ['dolphin.resume.', 'dolphin.enter.', 'dolphin.field.']) {
    if (js.includes(mark) !== probe) throw Error('Wrong browser instrumentation for ' + mark);
  }
  if (js.includes('dolphin.admit.') !== probe || js.includes('dolphinRecovery') !== probe)
    throw Error('Wrong browser scheduling probe');
  const symbolMap = probe && read('js.symbols');
  const manifest = {js:hash(js), wasm:hash(wasm), ...(probe && {symbols:hash(symbolMap)})};
  return {js, wasm, symbolMap, manifest, path:directory + 'engine.json'};
}

// Ninja can report success without relinking. Never certify a replacement
// map on a no-op build, even when the unchecked glue also changed.
export function checkProbeSymbols(previous, next) {
  if (previous.wasm === next.wasm && previous.symbols !== next.symbols)
    throw Error('Symbol map changed without a new WASM binary. Rebuild the probe in a clean directory.');
}

export function publishBrowserEngine(probe, inspectMemory, name) {
  const {wasm, path, manifest} = linkedEngine(probe, name);
  checkBrowserMemory(inspectMemory(wasm));
  if (probe && existsSync(path)) checkProbeSymbols(JSON.parse(readFileSync(path)), manifest);
  writeFileSync(path, JSON.stringify(manifest));
  return manifest;
}

export function browserEngine(probe, name) {
  const {js, wasm, symbolMap, path, manifest} = linkedEngine(probe, name);
  if (readFileSync(path, 'utf8') !== JSON.stringify(manifest)) throw Error('Browser engine changed since link');
  return {js, wasm, ...(probe && {symbolMap})};
}
