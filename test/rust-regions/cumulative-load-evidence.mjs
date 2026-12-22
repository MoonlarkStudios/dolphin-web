// SPDX-License-Identifier: GPL-2.0-or-later
// One marked admission binds the cumulative player to the offline load
// replay. Only the timing launches returned by this verifier are scored.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {publicPairCandidate,publicPairInstallation} from './public-pair-evidence.mjs';
import {markerGrowth} from './public-pair.js';

const modes = {A:'neither',B:'neither',C:'padded',D:'both'};
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function check(ok,stage) {
  if (!ok) throw Error('Invalid cumulative load evidence at '+stage);
}

// The full replay includes the two single edits, each with one extra
// four-byte RAM relocation record. Padding must match both edits' framing
// while installing a different pair of fragments.
function loadArms({bytes,candidate,emission,arms,sites}) {
  const [first,second] = sites.map(s => s.added);
  const added = first+second;
  const sizes = {neither:bytes,first:bytes+first+4,second:bytes+second+4,
    padded:candidate,both:candidate};
  check(sites.length === 2 && [bytes,first,second,candidate].every(n => count(n) && n > 0) &&
    candidate === bytes+added+8 && Object.keys(arms).length === 5 &&
    Object.entries(sizes).every(([mode,size]) => arms[mode]?.bytes === size &&
      Object.keys(arms[mode]).length === 2 && digest(arms[mode].applied)) &&
    new Set(Object.values(arms).map(a => a.applied)).size === 5 &&
    arms.both.applied === emission,'load replay');
  return {bytes,added,emission,arms:structuredClone(arms)};
}

function channels(row,browser,probe) {
  const {guest,preparation:{prepared:p}} = row;
  checkCompiler(p.regionCompiler);
  const channels = Object.keys(row).filter(k => k.startsWith('rust')).sort();
  check(row.browser === browser && guest.thread?.all?.cpuProfile === undefined &&
    !('outlineCounts' in row || 'privateExits' in row || 'privateReturn' in p || 'returnSetupMs' in p) &&
    same(channels,probe ? ['rustHits','rustLoads','rustPairCalls'] : []) &&
    Number.isFinite(p.loadSetupMs) && p.loadSetupMs >= 0 && guest.regions.queued === p.modules,
    'channels or queue');
  return p;
}

// The two load owners are in a different module from the paired body.
// Charge the replayed load growth first. The existing pair checks then
// reconcile the whole installation, including the FIFO assembler's delta.
function installed({loadGroup,...p},regions,base,control,growth) {
  const adjusted = {...base,bytes:base.bytes+growth,codeBytes:base.codeBytes+growth};
  return publicPairInstallation(p,regions,adjusted,control,!control);
}

export function cumulativeLoadEvidence({config},proof,markedRow,{entry,source}) {
  check(config.combined && digest(source) && count(entry) && !(entry%4) &&
    entry >= 0x80000000 && entry+51*4 <= 0x81800000,'recipe');
  const {bytes,added,emission,arms} = loadArms(proof);
  const {browser} = config;
  const base = structuredClone(config.weighted.regions);
  const p = channels(markedRow,browser,true);
  const {planDigest,placement,publicPair:pair,gather:g,loadGroup:probe} = p;
  const {audit,outputTables,proof:{tables,...original},...rest} = placement;
  check(Object.keys(placement).length === 6 && digest(planDigest) && digest(placement.batch?.digest) &&
    placement.batch.fragments === original.claimed,'placement');
  verifyPlacement({...config,apply:true},{...placement,planDigest},
    {...p,bytes:base.bytes,codeBytes:base.codeBytes});
  const timingPlacement = structuredClone({...rest,proof:original});
  const edit = publicPairCandidate(pair,'hits',source,placement.batch.outputBytes);
  // The caller also checks the marked replay and the execution counters.
  check(count(probe?.markers) && probe.markers >= 16*13 && probe.markers <= 16*21 && !(probe.markers%2) &&
    same(probe,{mode:'probe',emission,added,markers:probe.markers}),'marked loads');
  const admission = installed(p,markedRow.guest.regions,base,false,arms.both.bytes-bytes+probe.markers);
  const {marked,hintBytes,after} = pair;
  const {digest:activeDigest,sites,helpers,added:fifoBytes} = g;
  let controlDigest, active;

  return ({scene,id,pass},row) => {
    check(scene === 'D' && typeof id === 'string' && Object.hasOwn(modes,id) &&
      (pass === 1 || pass === 2),'arm');
    const mode = modes[id], control = id === 'A';
    const current = channels(row,browser,false);
    const {gather,publicPair,loadGroup} = current;
    check(current.planDigest === planDigest && same(current.placement,timingPlacement),'timing placement');
    check(same(publicPairCandidate(publicPair,control ? 'control' : 'timing',source,
      timingPlacement.batch.outputBytes),edit),'paired edit');
    check(same(loadGroup,{mode,added,emission,markers:0,applied:arms[mode].applied}),'load edit');
    const size = installed(current,row.guest.regions,base,control,arms[mode].bytes-bytes);
    // The paired edit can add imports and shift helper indexes. The load
    // edits change neither the import roster nor the number of writes.
    check(gather.sites === sites && gather.helpers === helpers,'helper counts');
    if (control) {
      check(controlDigest === undefined || controlDigest === gather.digest,'control roster');
      controlDigest = gather.digest;
      return;
    }
    check(gather.digest === activeDigest,'active roster');
    // Only the paired module can cross a code-section length boundary.
    // The load module stays in the same length class with or without
    // markers. Validate the marker delta before and after FIFO insertion.
    const delta = admission-size, fifoDelta = fifoBytes-gather.added;
    const framing = {after,marked,hintBytes};
    check(Math.abs(fifoDelta) <= 1 && markerGrowth(framing,delta) &&
      markerGrowth(framing,delta+fifoDelta),'marker framing');
    const timing = {size,added:gather.added};
    check(!active || same(active,timing),'timing sizes');
    active = timing;
  };
}
