// SPDX-License-Identifier: GPL-2.0-or-later
// Only the isolated return study serves the private assembler. Both
// the local link proof and the optimizer use the same module instance.
import {readFileSync} from 'node:fs';
import {placementOwnerRoutes} from './placement-routes.mjs';
import {privateAssembler} from './private-assembler.mjs';

const emitter = 'compiler/target/wasm32-unknown-unknown/release/examples/private_return.wasm';
const marker = 'test/gpr-traffic/emit.js';
const files = ['return-live','return-source','return-counters','private-return',
  'transfer-probe','transfer-markers','live-blocks','source-snapshot'];
const source = name => 'test/rust-regions/'+name+'.js';
export const returnInputs = [emitter,marker,...files.map(source)];
export const returnArms = Object.freeze({A:'cpp',B:'original',C:'copy',D:'budget'});

export function returnRoutes(routes,worker,census,mode) {
  const probe = mode === 'probe';
  if (!probe && !Object.values(returnArms).includes(mode)) throw Error('Unknown private return arm');
  const assembler = '/player/devices/aot-region-module.js';
  const adapted = privateAssembler(readFileSync(routes.get(assembler),'utf8'));
  routes.set('/player/private-return.wasm',emitter);
  routes.set('/player/census.wasm',census);
  if (probe) routes.set('/player/marker.js',marker);
  for (const name of files) routes.set('/player/'+name+'.js',source(name));
  const setup = `import {bindReturnProbe} from '/player/return-live.js';
import {coreAotKeyParts,coreHeapBases,coreAssembleOptions} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
import {patchRegionHeap} from './aot-region-module.js';
${probe ? "import {instrumentSites} from '/player/marker.js';" : ''}
if (window.privateReturnSelection?.mode !== '${mode}' || window.privateReturnStudy)
  throw Error('Missing private return selection');
const returnStart = performance.now();
const [returnWorker,returnCensus,returnLowering] = await Promise.all([
  WebAssembly.compileStreaming(fetch('/player/private-return.wasm')),
  WebAssembly.compileStreaming(fetch('/player/census.wasm')),
  WebAssembly.compileStreaming(fetch('/player/region-worker.wasm'))
]);
const returnCore = window.EJS_emulator.Module;
const returnAssembly = fragments => assembleRegion(fragments,
  {...coreAssembleOptions(returnCore).assemble,fragmentEntries:true}).bytes;
window.privateReturnStudy = bindReturnProbe(returnCore,
  {coreAotKeyParts,coreHeapBases,regionHash,patchRegionHeap,assemble:returnAssembly},
  {worker:returnWorker,census:returnCensus,lowering:returnLowering},
  window.privateReturnSelection.recipe,${probe ? 'instrumentSites' : 'undefined'},'${mode}');
window.returnSetupMs = performance.now()-returnStart;
delete window.privateReturnSelection;
`;
  const rewrite = placementOwnerRoutes(routes,worker,'privateReturnStudy',setup,{assemble:true,cpp:mode === 'cpp'});
  return (path,body) => path === assembler ? adapted : rewrite(path,body);
}
