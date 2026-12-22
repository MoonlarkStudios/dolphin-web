// SPDX-License-Identifier: GPL-2.0-or-later
// Only the private benchmark serves this compiler. The selection travels
// with its audited placement profile, never in a URL or generated script.
import {placementOwnerRoutes} from './placement-routes.mjs';
import {registerModes,runProbe} from './register-run.js';

const emitter = 'compiler/target/wasm32-unknown-unknown/release/examples/register_run.wasm';
const files = ['register-run-live','register-run','register-save','register-join','source-snapshot','live-blocks'];
const path = name => 'test/rust-regions/'+name+'.js';
export const registerRunInputs = [emitter,...files.map(path)];
export {registerArms,registerModes,runProbe} from './register-run.js';

export function registerDifference(before,after) {
  if (![before,after].every(row => Array.isArray(row) && row.length === 8 &&
      Array.from(row).every(n => Number.isSafeInteger(n) && n >= 0)) || after.some((n,i) => n < before[i]))
    throw Error('Invalid register run counters');
  return after.map((n,i) => n-before[i]);
}

export function registerRoutes(routes,worker,mode) {
  if (!registerModes.includes(mode)) throw Error('Unexpected register run mode');
  const probe = runProbe(mode);
  routes.set('/player/register-run.wasm',emitter);
  for (const name of files) routes.set('/player/'+name+'.js',path(name));
  if (probe) routes.set('/player/marker.js','test/gpr-traffic/emit.js');
  const setup = `import {bindRegisterRuns} from '/player/register-run-live.js';
import {coreAotKeyParts,coreHeapBases} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
${probe ? "import {instrumentSites} from '/player/marker.js';" : ''}
if (window.registerRunSelection?.mode !== '${mode}' || window.registerRunStudy)
  throw Error('Missing register run selection');
const registerStart = performance.now();
const registerCompiler = await WebAssembly.compileStreaming(fetch('/player/register-run.wasm'));
window.registerRunStudy = bindRegisterRuns(window.EJS_emulator.Module,
  {coreAotKeyParts,coreHeapBases,regionHash},registerCompiler,window.registerRunSelection${probe ? ',instrumentSites' : ''});
window.registerSetupMs = performance.now()-registerStart;
delete window.registerRunSelection;
`;
  return placementOwnerRoutes(routes,worker,'registerRunStudy',setup);
}
