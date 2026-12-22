// SPDX-License-Identifier: GPL-2.0-or-later
// Private comparison. No profile data is embedded in the served
// optimizer. The placement setup passes the two selected entries in memory.
import {ownerImports,placementOwnerRoutes} from './placement-routes.mjs';

const files = ['load-live','load-groups','live-blocks','source-snapshot'];
const source = name => 'test/rust-regions/'+name+'.js';
export const loadInputs = files.map(source);
export const loadArms = Object.freeze({A:'neither',B:'first',C:'second',D:'both'});

export function loadDifference(before,after) {
  if (![before,after].every(row => Array.isArray(row) && row.length === 12 &&
      Array.from(row).every(n => Number.isSafeInteger(n) && n >= 0)) || after.some((n,i) => n < before[i]))
    throw Error('Invalid grouped load counters');
  const counts = after.map((n,i) => n-before[i]);
  if (!Number.isSafeInteger(counts[0]+counts[6])) throw Error('Invalid grouped load total');
  return counts;
}

export function loadRoutes(routes,worker,analysis,census,mode = 'probe') {
  const probe = mode === 'probe';
  if (!probe && !Object.values(loadArms).includes(mode)) throw Error('Unknown load group arm');
  const setup = ownerImports(routes,probe)+loadSetup(routes,analysis,census,mode);
  return placementOwnerRoutes(routes,worker,'loadGroupStudy',setup);
}

export function loadSetup(routes,analysis,census,mode) {
  const probe = mode === 'probe';
  if (!probe && mode !== 'padded' && !Object.values(loadArms).includes(mode))
    throw Error('Unknown load group mode');
  routes.set('/player/analysis.wasm',analysis);
  routes.set('/player/census.wasm',census);
  for (const name of files) routes.set('/player/'+name+'.js',source(name));
  return `import {bindLoadProbe} from '/player/load-live.js';
if (!window.loadGroupSelection || window.loadGroupStudy ||
    window.loadGroupSelection.mode !== ${probe ? 'undefined' : "'"+mode+"'"})
  throw Error('Missing load group selection');
const loadStart = performance.now();
const [loadAnalysis,loadCensus] = await Promise.all([
  WebAssembly.compileStreaming(fetch('/player/analysis.wasm')),
  WebAssembly.compileStreaming(fetch('/player/census.wasm'))
]);
window.loadGroupStudy = bindLoadProbe(window.EJS_emulator.Module,
  {coreAotKeyParts,coreHeapBases,regionHash},{analysis:loadAnalysis,census:loadCensus},
  ${probe ? 'window.loadGroupSelection,instrumentSites' : "window.loadGroupSelection.recipe,undefined,'"+mode+"'"});
window.loadSetupMs = performance.now()-loadStart;
delete window.loadGroupSelection;
`;
}
