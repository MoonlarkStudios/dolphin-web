// SPDX-License-Identifier: GPL-2.0-or-later
// A fresh training launch determines two disjoint sets of sources. H
// observes both. A/B/C/D compile the full recipe but install none, the
// first set, the second set, or both. No PC or per-site rows leave here.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {observations} from './dispatch-evidence.mjs';
import {dualArm,dualChannels} from './dual-dispatch.mjs';
import {checkCompiler} from './gameplay.mjs';
import {checkGaps} from './gap-context.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {publicPairCandidate,publicPairCounts,publicPairLayout} from './public-pair-evidence.mjs';
import {markerGrowth} from './public-pair.js';

const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const empty = hash([]);
const widths = ['single','double','all'];
function check(ok,stage) {
  if (!ok) throw Error('Invalid dual dispatch evidence at '+stage);
}

function installed(d,id,summary) {
  const {singles,doubles} = summary;
  const {guards,growth,subsets,selection} = d;
  const single = ['B','D','H'].includes(id) ? singles : 0;
  const double = ['C','D','H'].includes(id) ? doubles : 0;
  check(same(guards,{single,double}) && d.local+d.external === singles+2*doubles &&
    [subsets?.single,subsets?.double,d.candidate].every(k => digest(k) && k !== empty) &&
    new Set([subsets.single,subsets.double,d.candidate]).size === 3 &&
    d.installed === (id === 'A' ? empty : selection ? subsets[selection] : d.candidate),
    'installed subset');
  // A section length can cross a LEB boundary only in the union, or
  // already in both subsets. The body deltas themselves are disjoint.
  check(growth && widths.every(k => count(growth[k]) && growth[k] > 0) &&
    growth.all > Math.max(growth.single,growth.double) &&
    Math.abs(growth.all-growth.single-growth.double) <= d.modules &&
    (id === 'H' ? d.added > growth.all : d.added === (id === 'A' ? 0 : growth[selection ?? 'all'])),
    'projected growth');
  return {candidate:d.candidate,recipe:d.recipe,subsets,local:d.local,external:d.external};
}

export function dualEvidence({config},{entry,source}) {
  check(config.combined && count(entry) && digest(source),'recipe');
  const base = config.weighted.regions;
  const sizes = new Map();
  let training, verified, timing;
  return ({id,pass},row) => {
    const {probe,pair:mode,selection} = dualArm(id);
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {dispatchExit:d,...placed} = p;
    const {publicPair:pair,gather:g,placement,planDigest} = placed;
    checkCompiler(p.regionCompiler);
    checkGaps(row.profile?.continuity ?? {});
    check(count(pass) && probe === (pass === 0) && dualChannels(row,id,probe) &&
      !('outlineCounts' in row) && !('privateExits' in row) && !('rust' in row) &&
      (probe ? !verified && id === (training ? 'H' : 'P') : verified),'order or channels');
    const {proof,applied,plan,batch} = placement;
    const {tables,...original} = proof;
    check(applied === true && digest(planDigest) && digest(proof.digest) && digest(batch?.digest) &&
      batch.fragments === proof.claimed && Object.keys(placement).length === (probe ? 6 : 4),
      'placement');
    // The directly compiled paired body has a different local layout.
    // It must be the sole source skipped by the original suffix matcher.
    check(d.modules === p.modules && [d.sites,d.local,d.external,d.added].every(count) &&
      d.sites > 0 && d.sites+1 === proof.claimed && d.skipped === 1 && d.skippedSources === hash([entry]) &&
      [d.roster,d.sources,d.recipe,d.candidate].every(digest) &&
      d.selection === (selection === 'all' ? undefined : selection) &&
      (id === 'A' ? !d.added : d.added > 0),'dispatch roster');
    const edit = publicPairCandidate(pair,mode,source,batch.outputBytes);
    const pairedBytes = publicPairLayout(placed,regions,base,true)-d.added;
    check(pairedBytes >= pair.after-pair.before+pair.marked+pair.hintBytes,'paired body size');
    const inputs = {original,applied,plan,batch,planDigest,edit,fifo:[g.digest,g.helpers,g.sites],
      sources:d.sources,roster:d.roster};
    check(!training || same(training.inputs,inputs),'translation, helper or placement drift');
    if (probe) {
      verifyPlacement({...config,apply:true},{...placement,planDigest},base);
      const {recipe,summary} = observations(row.rustDispatch,training?.recipe,true);
      const [direct,cold,interpreted,fallback] = publicPairCounts(row.rustPairCalls,row.rustHits-summary.visits);
      check(summary.singleHits && summary.firstHits && summary.secondHits,'both guard classes must execute');
      if (!training) {
        check(summary.sites === d.sites && d.sources === hash(row.rustDispatch.map(r => r[0])) &&
          !row.rustDispatch.some(r => r[0] === entry) && d.recipe === empty && d.candidate === empty &&
          !d.local && !d.external && ['growth','guards','subsets','installed'].every(k => !(k in d)),
          'training');
        training = structuredClone({inputs,recipe,summary,pairedBytes,marked:pair.marked,hintBytes:pair.hintBytes});
      } else {
        check(d.recipe === hash(training.recipe) && pairedBytes === training.pairedBytes &&
          pair.marked === training.marked && pair.hintBytes === training.hintBytes,'verification');
        verified = structuredClone({target:installed(d,id,summary),growth:d.growth,gather:g.added});
      }
      return {...summary,local:d.local,external:d.external,direct,cold,interpreted,fallback};
    }
    check(!('tables' in proof) && !('audit' in placement) && !('outputTables' in placement) &&
      same(verified.target,installed(d,id,training.summary)) &&
      markerGrowth({...training,after:pair.after},training.pairedBytes-pairedBytes),'timing receipt');
    // Only the module containing the marked paired function can change
    // the framing of the projected unmarked size between H and timing.
    const projection = {pairedBytes,growth:d.growth};
    const size = [d.added,g.added,p.codeBytes];
    check(widths.every(k => Math.abs(verified.growth[k]-d.growth[k]) <= 1) &&
      Math.abs(verified.gather-g.added) <= p.modules && (!timing || same(timing,projection)) &&
      (!sizes.has(id) || same(sizes.get(id),size)),'timing size');
    timing ??= structuredClone(projection);
    sizes.set(id,size);
  };
}
