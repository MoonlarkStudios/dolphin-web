// SPDX-License-Identifier: GPL-2.0-or-later
// This private study keeps the weighted batch, public pair and FIFO edits
// fixed. Only the direct scalar runs differ between timed arms.
import {gatherRoutes} from './gather-store.mjs';
import {ownerImports,placementOwnerRoutes} from './placement-routes.mjs';
import {publicPairSetup} from './public-pair-routes.mjs';

const compiler = 'compiler/target/research/wasm32-unknown-unknown/release/examples/scalar_prefix.wasm';
const adapter = 'test/rust-regions/scalar-study.js';
const binder = 'test/rust-regions/scalar-prefix.js';
export const scalarInputs = [compiler,adapter,binder,'test/rust-regions/scalar-routes.mjs',
  'test/benchmark.mjs','test/compare-hosts.mjs','test/gpr-traffic/emit.js',
  'test/audio-continuity.mjs','test/rust-regions/gap-context.mjs'];

export function scalarArm(id) {
  if (!['P','H','A','B','C','D'].includes(id)) throw Error('Unknown scalar arm');
  const probe = id === 'P' || id === 'H';
  return {probe,pair:probe ? 'hits' : 'timing'};
}

export function scalarSelection(env) {
  const id = env.BENCH_SCALAR_RUN;
  if (id === undefined) return;
  if (['PLACEMENT_PROBE','LOAD_GROUP','PRIVATE_RETURN','REGISTER_RUN','CUMULATIVE_LOAD',
    'PUBLIC_PAIR','GATHER_STORE','PLACEMENT_AUDIT','FALLBACK_STUDY','ENDIAN','LANES','BIAS']
    .some(k => env['BENCH_'+k] !== undefined))
    throw Error('Expected one scalar arm');
  return {id,...scalarArm(id)};
}

function counters(row) {
  return Array.isArray(row) && row.length === 4 && Object.keys(row).length === 4 &&
    Array.from(row).every(n => Number.isSafeInteger(n) && n >= 0);
}

export function scalarHits(id,pairs,visits) {
  if (!scalarArm(id).probe || !counters(pairs) || !pairs[0] ||
      (id === 'H' ? !counters(visits) : visits !== undefined))
    throw Error('Invalid scalar counters');
  if (id === 'H') {
    // A family may always fall back on this workload. Require evidence
    // of both families executing and at least one direct completion.
    const [arithmetic,slowArithmetic,loads,slowLoads] = visits;
    if (!(arithmetic || slowArithmetic) || !(loads || slowLoads) || !(arithmetic || loads))
      throw Error('Missing scalar execution');
  }
  const hits = [...pairs,...(visits ?? [])].reduce((n,v) => n+v,0);
  if (!Number.isSafeInteger(hits)) throw Error('Invalid scalar total');
  return hits;
}

export function scalarRoutes(routes,worker,id) {
  const {probe,pair} = scalarArm(id);
  routes.set('/player/scalar-prefix.wasm',compiler);
  routes.set('/player/scalar-prefix.js',binder);
  routes.set('/player/scalar-study.js',adapter);
  const setup = ownerImports(routes,probe)+`
import {bindScalarStudy} from '/player/scalar-study.js';
if (window.scalarSelection?.id !== '${id}' || window.scalarStudy || window.cumulativeScalarStudy)
  throw Error('Missing scalar selection');
const {batchCompiler,entries} = window.scalarSelection;
const pairEntry = window.publicPairSelection.recipe.entry;
delete window.scalarSelection;
`+publicPairSetup(routes,pair)+`
const scalarCompiler = await WebAssembly.compileStreaming(fetch('/player/scalar-prefix.wasm'));
window.scalarStudy = bindScalarStudy(window.EJS_emulator.Module,
  {coreAotKeyParts,coreHeapBases,regionHash},scalarCompiler,batchCompiler,'${id}',
  ${id === 'H' ? 'instrumentSites' : 'undefined'},pairEntry,entries);
window.cumulativeScalarStudy = {
  remember:window.scalarStudy.remember,
  capture(m,plan,result) {
    window.publicPairStudy.capture(m,plan,result);
    window.scalarStudy.capture(m,plan,result);
  },
  lower(claimed,lowered) {
    const paired = window.publicPairStudy.lower(claimed,lowered);
    return window.scalarStudy.lower(claimed,paired);
  }
};
`;
  const placed = placementOwnerRoutes(routes,worker,'cumulativeScalarStudy',setup,{remember:true});
  return gatherRoutes(routes,placed,'timing');
}
