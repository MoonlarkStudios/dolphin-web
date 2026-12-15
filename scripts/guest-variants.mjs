// Bind each optional standalone package to the mode reported by the
// staged interpreter. A build can include several independent experiments.
export const standaloneVariants = new Map([
  ['fast', {mode:3, build:'fast'}],
  ['swap', {mode:4, build:'codegen'}],
  ['fp', {mode:5, build:'codegen'}]
].map(([name, variant]) => [name, {...variant, folder:name + '/', linked:false}]));

// Enable a whole build group whenever any of its files occur in the
// manifest. A partial group must fail even if stale files exist on disk.
export function packagedVariants(manifest) {
  const variants = [...standaloneVariants];
  const files = Object.keys(manifest);
  const builds = new Set(variants.filter(([, v]) => files.some(file => file.startsWith(v.folder)))
    .map(([, v]) => v.build));
  const enabled = variants.filter(([, v]) => builds.has(v.build));
  const wasm = 'dolphin-core-upstream.wasm';
  const seen = new Set([manifest[wasm]]);
  for (const [name, {folder, build}] of enabled) {
    const hash = manifest[folder + wasm];
    if (!hash) throw Error('Incomplete guest build. Run npm run build:guest-' + build);
    if (seen.has(hash)) throw Error('Repeated WASM binary for ' + name);
    seen.add(hash);
  }
  return enabled;
}
