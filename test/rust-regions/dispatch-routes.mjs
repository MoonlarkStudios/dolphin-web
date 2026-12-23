// SPDX-License-Identifier: GPL-2.0-or-later
// Run only on the isolated, authenticated analysis assembler. The gather
// adapter supplies its original imports in control mode. Both experiments
// run after entry claims and the complete cumulative optimizer.
import {dispatchRecipe} from './dispatch-exit.js';

const emitter = 'compiler/target/wasm32-unknown-unknown/release/examples/dispatch_exit.wasm';
export const dualEmitter = 'compiler/target/research/wasm32-unknown-unknown/release/examples/dispatch_exit.wasm';
const adapter = 'test/rust-regions/dispatch-exit.js';
const suffix = 'test/rust-regions/fallback-layout.js';
export const dispatchInputs = [emitter,adapter,suffix,'test/rust-regions/dispatch-routes.mjs',
  'test/rust-regions/dispatch-evidence.mjs','test/rust-regions/placement-study.mjs',
  'test/rust-regions/placement-factorial.mjs','test/rust-regions/placement-match.mjs',
  'test/compare-hosts.mjs','test/benchmark.mjs','test/rust-regions/gameplay.mjs'];

export function dispatchModule(source) {
  function patch(needle,replacement) {
    const parts = source.split(needle);
    if (parts.length !== 2) throw Error('Unexpected dispatch assembler');
    source = parts.join(replacement);
  }
  const start = 'const entryOwner = new Map();';
  patch(start,'fragments = exits.patch(fragments,{helpers,pcOffset,chain});\n  '+start);
  const count = 'const originalCode = code.length-countGrowth;';
  patch(count,count+'\n  exits.record(FIRST,entryOwner,originalCode);');
  return 'let exits; export function bindExits(s) { if (exits) throw Error("Duplicate exit binding"); exits=s; }\n'+source;
}

export function dispatchRoutes(routes,previous,{mode,recipe,selection = 'all',arm}) {
  const predictions = dispatchRecipe(mode,recipe,selection);
  if (arm === undefined && (selection !== 'all' || predictions.some(row => row.length !== 2)))
    throw Error('Paired exits require the research emitter');
  const subset = selection === 'all' ? '' : ','+JSON.stringify(selection);
  routes.set('/player/dispatch-exit.wasm',arm === undefined ? emitter : dualEmitter);
  routes.set('/player/dispatch-exit.js',adapter);
  routes.set('/player/fallback-layout.js',suffix);
  const setup = `import {bindDispatch} from '/player/dispatch-exit.js';
import {bindExits} from './aot-region-module.js';
const exitCompiler = await WebAssembly.compileStreaming(fetch('/player/dispatch-exit.wasm'));
const exitStudy = bindDispatch(window.EJS_emulator.Module,'${mode}',exitCompiler,${JSON.stringify(predictions)}${subset});
bindExits(exitStudy);
window.dispatchStudy = exitStudy;
`;
  return (path,bytes) => {
    const body = previous(path,bytes);
    if (path === '/player/devices/aot-region-module.js') return dispatchModule(body);
    return path === '/player/devices/aot-optimizer.js' ? setup+body : body;
  };
}
