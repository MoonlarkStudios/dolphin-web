// SPDX-License-Identifier: GPL-2.0-or-later
// Mounted only by the private benchmark server on a weighted batch.
import {ownerImports,placementOwnerRoutes} from './placement-routes.mjs';

const compiler = 'compiler/target/wasm32-unknown-unknown/release/paired_worker.wasm';
const files = ['public-pair','paired-body','live-blocks','source-snapshot'];
const path = name => 'test/rust-regions/'+name+'.js';
export const publicPairInputs = [compiler,...files.map(path),
  'test/rust-regions/public-pair-routes.mjs','test/rust-regions/public-pair-evidence.mjs',
  'test/rust-regions/public-pair-selection.mjs','test/desktop/machine/weights.mjs'];

export function publicPairDifference(before,after) {
  if (![before,after].every(row => Array.isArray(row) && row.length === 4 &&
      Array.from(row).every(n => Number.isSafeInteger(n) && n >= 0)) || after.some((n,i) => n < before[i]))
    throw Error('Invalid public pair counters');
  return after.map((n,i) => n-before[i]);
}

export function publicPairRoutes(routes,worker,mode) {
  const setup = ownerImports(routes,mode === 'hits')+publicPairSetup(routes,mode);
  return placementOwnerRoutes(routes,worker,'publicPairStudy',setup);
}

export function publicPairSetup(routes,mode) {
  if (!['control','timing','hits'].includes(mode)) throw Error('Unexpected public pair mode');
  const probe = mode === 'hits';
  routes.set('/player/public-pair.wasm',compiler);
  for (const name of files) routes.set('/player/'+name+'.js',path(name));
  return `import {bindPublicPair} from '/player/public-pair.js';
if (window.publicPairSelection?.mode !== '${mode}' || window.publicPairStudy)
  throw Error('Missing public pair selection');
const pairStart = performance.now();
const pairCompiler = await WebAssembly.compileStreaming(fetch('/player/public-pair.wasm'));
window.publicPairStudy = bindPublicPair(window.EJS_emulator.Module,
  {coreAotKeyParts,coreHeapBases,regionHash},pairCompiler,window.publicPairSelection${probe ? ',instrumentSites' : ''});
window.pairSetupMs = performance.now()-pairStart;
delete window.publicPairSelection;
`;
}
