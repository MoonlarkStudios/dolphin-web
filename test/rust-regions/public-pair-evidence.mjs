// SPDX-License-Identifier: GPL-2.0-or-later
// Shadow compile the same public body in every arm. Only B/D and their
// marked probes install it. The FIFO helper redirect is independent.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {markerGrowth} from './public-pair.js';

const modes = {A:'control',B:'timing',C:'control',D:'timing',P:'hits',H:'hits'};
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function check(ok,stage) {
  if (!ok) throw Error('Invalid public pair evidence at '+stage);
}

// Count visits. The combined body finishes directly or delegates to
// the original on refusal. It has no post-success private transfer.
export function publicPairCounts(array,hits) {
  check(Array.isArray(array) && array.length === 4 && Object.keys(array).length === 4 &&
    [0,1,2,3].every(i => Object.hasOwn(array,i) && count(array[i])),'counters');
  const [hot,cold,interpreted,fallback] = array;
  check(hot > 0 && count(hits) && hot+cold+interpreted+fallback === hits,'execution');
  return [hot,cold,interpreted,fallback];
}

export function publicPairCandidate(pair,mode,source,limit) {
  const {input,output,before,after,marked,hintBytes,setupMs} = pair ?? {};
  check(pair?.mode === mode && Object.keys(pair).length === 9 && pair.source === source &&
    digest(input) && digest(output) && input !== output && Number.isFinite(setupMs) && setupMs >= 0 &&
    count(before) && before > 0 && before <= limit && count(after) && after > before &&
    after <= 262144 && count(hintBytes) && hintBytes <= 2*marked &&
    count(marked) && (mode === 'hits' ? marked >= 4*13 && marked <= 4*21 && !(marked%2) : !marked),
    'candidate');
  return {input,output,source,before,after};
}

export function publicPairLayout(p,regions,base,fifo) {
  const {gather:g} = p;
  check(g?.link === 1 && Object.keys(g).length === 8 && g.mode === (fifo ? 'timing' : 'control') &&
    g.modules === p.modules && g.bytes === p.codeBytes && digest(g.digest) &&
    count(g.helpers) && g.helpers > 0 && g.helpers <= 3*g.modules &&
    count(g.sites) && g.sites >= g.helpers && count(g.added) &&
    (fifo ? g.added > g.helpers : g.added === 0),'gather binding');
  const {codeBytes,bytes} = base;
  const normalized = {...p,codeBytes,bytes};
  const growth = p.codeBytes-codeBytes;
  check(Object.entries(base).every(([k,v]) => normalized[k] === v) &&
    count(p.codeBytes) && count(p.bytes) && p.bytes-bytes === growth &&
    regions.bytes === p.codeBytes && regions.installed === p.modules && regions.mapped === p.entries &&
    ['declined','invalid','stale'].every(k => p[k] === 0 && (!(k in regions) || regions[k] === 0)) &&
    !Object.keys(p).some(k => k.startsWith('rust')) &&
    ['blockInputs','blockSelection','call','study','outline','chainStub',
      'insertion','dispatchExit','loadGroup','registerRun','registerSetupMs'].every(k => !(k in p)),
    'installation');
  // Only the FIFO expansion is included in g.added. The assembled module
  // may also need new imports and longer section or body length fields.
  return growth-g.added;
}

export function publicPairInstallation(p,regions,base,control,fifo) {
  const pair = p.publicPair;
  const installed = publicPairLayout(p,regions,base,fifo);
  check(control ? installed === 0 : installed >= pair.after-pair.before+pair.marked+pair.hintBytes,'body growth');
  return installed;
}

export function publicPairEvidence({config},recipe) {
  check(config.combined && digest(recipe?.source),'recipe');
  const {source} = recipe;
  const base = config.weighted.regions;
  const sizes = new Map(), helpers = new Map();
  let first, verified, timing;
  return ({id,pass},row) => {
    check(typeof id === 'string' && Object.hasOwn(modes,id) && count(pass),'arm');
    const mode = modes[id], probe = mode === 'hits', control = mode === 'control';
    const fifo = id === 'C' || id === 'D' || id === 'H';
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {publicPair:pair,placement,gather:g,planDigest} = p;
    checkCompiler(p.regionCompiler);
    const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
    check(probe === (pass === 0) && !('outlineCounts' in row) && !('privateExits' in row) &&
      (probe ? !verified && id === (first ? 'H' : 'P') && diagnostics.length === 2 &&
        diagnostics.includes('rustPairCalls') && diagnostics.includes('rustHits') :
        verified && !diagnostics.length),'order or channels');
    const {proof,applied,plan,batch} = placement;
    const {tables,...original} = proof;
    check(applied === true && digest(planDigest) && digest(proof.digest) && digest(batch?.digest) &&
      batch.fragments === proof.claimed && Object.keys(placement).length === (probe ? 6 : 4),
      'placement');
    const edit = publicPairCandidate(pair,mode,source,batch.outputBytes);
    const installed = publicPairInstallation(p,regions,base,control,fifo);
    const inputs = {original,applied,plan,batch,planDigest,edit,helpers:g.helpers,sites:g.sites};
    check(!first || same(first.inputs,inputs),'translation, placement or candidate changed');
    // The new fp and interpret imports can shift existing helper indexes.
    // Markers introduce no imports. Bind the full roster within each class.
    check(!helpers.has(control) || helpers.get(control) === g.digest,'helper roster');
    check(!sizes.has(id) || sizes.get(id) === g.added,'gather size');
    let result;
    if (probe) {
      verifyPlacement({...config,apply:true},{...placement,planDigest},base);
      result = publicPairCounts(row.rustPairCalls,row.rustHits);
      if (!first) first = {inputs:structuredClone(inputs),installed,marked:pair.marked,hintBytes:pair.hintBytes};
      else {
        check(first.installed === installed && first.marked === pair.marked &&
          first.hintBytes === pair.hintBytes,'probe size');
        verified = true;
      }
    } else {
      check(!('tables' in proof) && !('audit' in placement) && !('outputTables' in placement),
        'timing diagnostics');
      if (!control) {
        check(markerGrowth({...first,after:pair.after},first.installed-installed) &&
          (timing === undefined || timing === installed),'timing size');
        // H and D use the same helper bodies. Only one module gains
        // markers, which can move its code section across a LEB boundary.
        if (fifo) check(Math.abs(g.added-sizes.get('H')) <= 1,'gather framing');
        timing = installed;
      }
    }
    helpers.set(control,g.digest);
    sizes.set(id,g.added);
    return result;
  };
}
