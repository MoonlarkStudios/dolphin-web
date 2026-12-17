// Bind each optional standalone package to the mode reported by the
// staged interpreter. A build can include several independent experiments.
export const standaloneVariants = new Map([
  ['fast', {mode:3, build:'fast'}],
  ['swap', {mode:4, build:'codegen'}],
  ['fp', {mode:5, build:'codegen'}],
  ['guard', {mode:6, build:'guard'}],
  ['fallback', {mode:7, build:'guard'}],
  ['regions', {mode:20, build:'regions'}]
].map(([name, variant]) => [name, {...variant, folder:name + '/', linked:false}]));

// Only these region probes may replace the RetroArch worker in a replay.
export const workerRegions = ['region-rfi', 'region-continue'];

const wasm = 'dolphin-core-upstream.wasm';
export const standaloneFiles = ['dolphin-core-upstream.js', wasm, 'dolphin-core-upstream.js.symbols'];

// Enable a whole build group whenever any of its files occur in the
// manifest. A partial group must fail even if stale files exist on disk.
export function packagedVariants(manifest) {
  const variants = [...standaloneVariants];
  const files = Object.keys(manifest);
  const builds = new Set(variants.filter(([, v]) => files.some(file => file.startsWith(v.folder)))
    .map(([, v]) => v.build));
  const enabled = variants.filter(([, v]) => builds.has(v.build));
  const seen = new Set([manifest[wasm]]);
  for (const [name, {folder, build}] of enabled) {
    if (standaloneFiles.some(file => !manifest[folder + file]))
      throw Error('Incomplete guest build. Run npm run build:guest-' + build);
    const hash = manifest[folder + wasm];
    if (seen.has(hash)) throw Error('Repeated WASM binary for ' + name);
    seen.add(hash);
  }
  return enabled;
}
