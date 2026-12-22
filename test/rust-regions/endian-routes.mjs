// SPDX-License-Identifier: GPL-2.0-or-later
// All six treatments keep the weighted batch, public pair and FIFO edits.
// Only the last, independent research worker varies its vector rewrites.
import {gatherRoutes} from './gather-store.mjs';
import {ownerImports,placementOwnerRoutes} from './placement-routes.mjs';
import {publicPairSetup} from './public-pair-routes.mjs';

const adapter = 'test/rust-regions/endian.js';
export const endianInputs = [adapter,'test/rust-regions/endian-routes.mjs',
  'test/benchmark.mjs','test/compare-hosts.mjs'];

export function endianArm(id) {
  if (!['P','H','A','B','C','D'].includes(id)) throw Error('Unknown endian arm');
  const probe = id === 'P' || id === 'H';
  return {probe,pair:probe ? 'hits' : 'timing'};
}

// The ordinary owner-study checks still require the weighted batch and
// reject diagnostics. Never let an inherited switch alter either control.
export function endianSelection(env) {
  const lanes = env.BENCH_LANES !== undefined;
  const bias = env.BENCH_BIAS !== undefined;
  if (Number(lanes)+Number(bias)+Number(env.BENCH_ENDIAN !== undefined) > 1)
    throw Error('Expected one vector study');
  const id = lanes ? env.BENCH_LANES : bias ? env.BENCH_BIAS : env.BENCH_ENDIAN;
  if (id === undefined) return;
  const arm = endianArm(id);
  if (['PLACEMENT_PROBE','LOAD_GROUP','PRIVATE_RETURN','REGISTER_RUN','CUMULATIVE_LOAD',
    'PUBLIC_PAIR','GATHER_STORE','PLACEMENT_AUDIT','FALLBACK_STUDY'].some(k => env['BENCH_'+k] !== undefined))
    throw Error('Expected one endian arm');
  return {id,...arm,...(lanes && {lanes}),...(bias && {bias})};
}

function valid(row,length) {
  return Array.isArray(row) && row.length === length && Object.keys(row).length === length &&
    Array.from(row).every(n => Number.isSafeInteger(n) && n >= 0);
}

export function endianDifference(before,after) {
  if (!valid(before,2) || !valid(after,2) || after.some((n,i) => n < before[i]))
    throw Error('Invalid endian snapshots');
  return after.map((n,i) => n-before[i]);
}

export function endianHits(id,pairs,visits) {
  if (!endianArm(id).probe || !valid(pairs,4) || !pairs[0] ||
      (id === 'H' ? !valid(visits,2) : visits !== undefined))
    throw Error('Invalid endian counters');
  const hits = pairs.reduce((n,v) => n+v,0) + (visits ? visits[0]+visits[1] : 0);
  if (!Number.isSafeInteger(hits)) throw Error('Invalid endian total');
  return hits;
}

export function endianRoutes(routes,worker,research,id,firstPass) {
  const {probe,pair} = endianArm(id);
  if (![undefined,'lanes','bias'].includes(firstPass)) throw Error('Unknown endian prepass');
  routes.set('/player/endian.js',adapter);
  routes.set('/player/endian.wasm',research);
  const setup = ownerImports(routes,probe)+`
import {bindEndian} from '/player/endian.js';
if (window.endianSelection !== '${id}' || window.endianStudy || window.cumulativeEndianStudy)
  throw Error('Missing endian selection');
const pairEntry = window.publicPairSelection.recipe.entry;
delete window.endianSelection;
`+publicPairSetup(routes,pair)+`
const endianCompiler = await WebAssembly.compileStreaming(fetch('/player/endian.wasm'));
window.endianStudy = bindEndian(window.EJS_emulator.Module,endianCompiler,'${id}',
  ${id === 'H' ? 'instrumentSites' : 'undefined'},pairEntry${firstPass ? ','+JSON.stringify(firstPass) : ''});
window.cumulativeEndianStudy = {
  capture:window.publicPairStudy.capture,
  lower(claimed,lowered) {
    const paired = window.publicPairStudy.lower(claimed,lowered);
    return window.endianStudy.lower(paired);
  }
};
`;
  return gatherRoutes(routes,placementOwnerRoutes(routes,worker,'cumulativeEndianStudy',setup),'timing');
}
