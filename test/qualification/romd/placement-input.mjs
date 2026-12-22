// SPDX-License-Identifier: GPL-2.0-or-later
// Private bridge from a checked engineering study to a development-only
// player. Keep foreign addresses, training data and media off the portal.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {placementReference} from '../../rust-regions/placement-study.mjs';
import {verifyPlacement} from '../../rust-regions/placement-match.mjs';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
function check(ok) {
  if (!ok) throw Error('Qualification failed at dispatch placement');
}

// Recompute the same commitment from the two recorded manifests and
// the mounted inline worker when reporting a completed private suite.
export function placementPair(baseline,rust,worker) {
  if (![baseline,rust,worker].every(digest) || baseline === rust) throw Error('Invalid placement pair');
  return createHash('sha256').update(JSON.stringify([baseline,rust,worker])).digest('hex');
}

export function labPlacement(directory,scene,combined = false) {
  return placementReference(directory,scene,combined).config;
}

// Validate in Node. The expected receipts and the other manifest never
// go to the player. Both timing arms bind the same candidate and recipe.
export function dispatchForPlayer({placement,identity,worker,variant,assembly,level,seed,direct}) {
  if (placement?.exit === undefined) {
    check(placement?.baselineIdentity === undefined);
    return;
  }
  const {exit,baselineIdentity,pairDigest} = placement;
  const {mode,recipe,expected} = exit ?? {};
  check(variant === 'rust' && assembly === 'inline' && !direct && placement.combined === true &&
    placement.apply === true && worker === placement.worker &&
    pairDigest === placementPair(baselineIdentity,identity,worker) &&
    ['control','verify','timing'].includes(mode) &&
    (mode !== 'verify' || (!seed && ['performance','compatibility'].includes(level))) &&
    Array.isArray(recipe) && recipe.length > 0 && recipe.length <= 65536);
  let prior = -1;
  for (const pair of recipe) {
    check(Array.isArray(pair) && pair.length === 2 && count(pair[0]) && pair[0] <= 0xffffffff &&
      !(pair[0]&3) && pair[0] > prior && count(pair[1]) && pair[1] <= 0xffffffff);
    prior = pair[0];
  }
  check(expected?.recipe === createHash('sha256').update(JSON.stringify(recipe)).digest('hex'));
  return {mode,recipe};
}

// Run in the isolated frame only, after the ordinary sign-in, authorization,
// playability and frame checks. The player never reads a recipe from a URL.
export async function activate({origin,version,identity,diagnostics,apply,data,batch = false,exit}) {
  const meta = document.querySelector('meta[name="romd-dolphin"]');
  if (!window.crossOriginIsolated || window === window.top || location.origin !== origin ||
      !/^[a-f0-9]{64}$/.test(identity) || typeof apply !== 'boolean' ||
      typeof batch !== 'boolean' || (batch && !apply) ||
      meta?.content !== [batch ? 'rust' : 'baseline',version,identity,+diagnostics].join(':') ||
      window.placementStudy || window.readRegionPlan || window.dispatchStudy ||
      (exit !== undefined && (!batch || !['control','timing','verify'].includes(exit?.mode))))
    throw Error('Incompatible placement player');
  const path = origin+'/dolphin/lab/'+identity+'/data/cores/dolphin-webgpu/placement/setup.js';
  const {preparePlacement} = await import(path);
  await preparePlacement({apply,data,batch,...(exit && {exit:{mode:exit.mode,recipe:exit.recipe}})});
}

export function verifyMounted(config,observed,regions) {
  const {exit,baselineIdentity} = config;
  let base = regions;
  if (exit !== undefined) {
    const {mode,added,...shape} = observed.exit ?? {};
    check(config.combined === true && config.apply === true && digest(baselineIdentity) &&
      mode === exit.mode && ['control','timing','verify'].includes(mode) &&
      count(added) && (mode === 'control' ? added === 0 : added > 0) &&
      same(shape,exit.expected) && Object.keys(shape).length === 9 &&
      [shape.roster,shape.sources,shape.recipe,shape.candidate].every(digest) &&
      [shape.modules,shape.sites,shape.skipped,shape.local,shape.external].every(count) &&
      shape.modules === regions.modules && shape.sites+shape.skipped === observed.proof?.claimed &&
      shape.sites >= exit.recipe.length && shape.local+shape.external === exit.recipe.length &&
      count(regions.codeBytes) && count(regions.bytes) &&
      regions.declined === 0 && regions.invalid === 0 && regions.stale === 0);
    // Only the comparison against the original placement strips the
    // prefix and its framing. Retain actual installed sizes in status.
    base = {...regions,codeBytes:regions.codeBytes-added,bytes:regions.bytes-added};
  } else check(observed.exit === undefined && baselineIdentity === undefined);
  return {...verifyPlacement(config,observed,base),
    ...(config.combined && {combined:true,pairDigest:config.pairDigest}),
    ...(exit && {baselineIdentity,exit:observed.exit})};
}

export async function mountedPlacement(frame,config,regions) {
  let observed;
  try {
    observed = await frame.evaluate(async n => {
      const planDigest = await window.readRegionPlan(n);
      const layout = window.EJS_emulator.Module._DolphinWeb_AotLayoutHash() >>> 0;
      const placement = await window.placementStudy.report({audit:true});
      if ('exit' in placement) throw Error();
      const exit = await window.dispatchStudy?.report();
      return {...placement,planDigest,layout,exit};
    },regions.modules);
  } catch {
    throw Error('Qualification failed at placement coverage');
  }
  if (observed.layout !== 0x225b3795) throw Error('Qualification failed at placement layout');
  return verifyMounted(config,observed,regions);
}

// Retain per-source samples in a closure in this frame. A JSHandle
// invokes the closing sample after the final fence, returning only totals.
export async function startDispatch({sources,epoch}) {
  const study = window.dispatchStudy, e = window.EJS_emulator, core = e.Module;
  const generation = core._GetLastLoadedCheckpointGeneration() >>> 0;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  function live() {
    const stats = core.presentation?.stats;
    if (window.dispatchStudy !== study || window.EJS_emulator !== e || e.Module !== core ||
        !e.started || e.paused || document.hidden || !stats?.active || !stats.direct ||
        !count(epoch) || !epoch || stats.epoch !== epoch || stats.appliedEpoch !== epoch ||
        !generation || (core._GetLastLoadedCheckpointGeneration() >>> 0) !== generation)
      throw Error('Invalid dispatch window');
  }
  async function snapshot() {
    live();
    const rows = await study.stableSnapshot();
    live();
    if (!Array.isArray(rows) || rows.length !== sources.length) throw Error('Invalid dispatch roster');
    return rows;
  }
  const first = await snapshot();
  return async () => {
    const last = await snapshot();
    let visits = 0, hits = 0;
    for (const [i,source] of sources.entries()) {
      for (const r of [first[i],last[i]]) {
        if (!Array.isArray(r) || r.length !== 7 || r[0] !== source ||
            r[2] !== 0 || r[4] !== 0 || r[5] !== 0 ||
            ![r[1],r[3],r[6]].every(count) || r[1] !== r[3]+r[6])
          throw Error('Invalid dispatch sample');
      }
      if (last[i][3] < first[i][3] || last[i][6] < first[i][6]) throw Error('Dispatch counter reset');
      visits += last[i][1]-first[i][1];
      hits += last[i][3]-first[i][3];
    }
    if (!count(visits) || !count(hits) || !hits || hits > visits) throw Error('Missing dispatch hits');
    return {visits,hits};
  };
}
