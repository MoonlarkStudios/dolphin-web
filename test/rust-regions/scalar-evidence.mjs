// SPDX-License-Identifier: GPL-2.0-or-later
// Both probes and all timings use the same weighted placement, five-pass
// batch, public paired body and FIFO roster. Only the scalar runs vary.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {checkGaps} from './gap-context.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {publicPairCandidate,publicPairLayout} from './public-pair-evidence.mjs';
import {scalarArm,scalarHits} from './scalar-routes.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const width = n => n < 128 ? 1 : n < 16384 ? 2 : 3;
function check(ok,stage) {
  if (!ok) throw Error('Invalid scalar evidence at '+stage);
}

function checkClass(group,active,withLoads) {
  const {runs,math,fused,overwritten,reads,bytes} = group;
  const words = math+reads;
  // At least one destination survives per run. An overwritten definition
  // may have come from a load, even when the last definition is arithmetic.
  check(Object.keys(group).length === 7 &&
    [runs,math,fused,overwritten,reads,bytes,words].every(count) &&
    !!runs === active && !!bytes === active && bytes <= 16384*runs &&
    math >= 2*runs && fused <= math && words <= 64*runs &&
    (withLoads ? reads >= runs : reads === 0) &&
    words-overwritten >= runs && words-overwritten <= 32*runs &&
    (active ? digest(group.digest) : group.digest === null),'class');
}

function validateEdits(id,{modules,scalar:s,placement:{batch,proof}}) {
  const {fragments,changed,arithmetic,loads,added,marked,bodyBytes,hintBytes,heapBytes,setupMs} = s;
  const both = id === 'H' || id === 'D';
  checkClass(arithmetic,both || id === 'B',false);
  checkClass(loads,both || id === 'C',true);
  const runs = arithmetic.runs+loads.runs;
  check(s.id === id && Object.keys(s).length === 13 && s.skipped === 1 && fragments === batch.fragments &&
    [fragments,changed,runs,added,marked,bodyBytes,hintBytes,heapBytes].every(count) &&
    !!changed === !!runs && changed < fragments && changed <= runs &&
    (changed ? digest(s.digest) : s.digest === null) &&
    Number.isFinite(setupMs) && setupMs >= 0,'owners');

  // Each run ends with one extra end. Each changed owner extends its
  // declarations once, even for overlapping arithmetic and load owners.
  // Both counters in H use an odd number of bytes per increment.
  const markers = id === 'H' ? 2*runs : 0;
  check(added === arithmetic.bytes+loads.bytes+runs+2*changed &&
    heapBytes >= 4*loads.runs && heapBytes-4*loads.runs <= Math.min(modules,loads.runs) &&
    marked >= 13*markers && marked <= 21*markers && marked%2 === 0 &&
    bodyBytes <= 2*changed && hintBytes <= (changed ? 2*proof.relocations : 0),'framing');
  return {arithmetic,loads,changed,heapBytes,digest:s.digest};
}

function checkComposition(id,counts,arms) {
  if (id === 'A') return;
  const both = arms.get('H').counts;
  if (id === 'D') {
    check(same(counts,both),'combined output');
    return;
  }
  // A class must choose identical edits independently of the other class.
  // Owners may overlap. Check the union in either arrival order.
  const arithmetic = id === 'B';
  const key = arithmetic ? 'arithmetic' : 'loads';
  const other = arms.get(arithmetic ? 'C' : 'B');
  const limit = other ? other.counts.changed : (arithmetic ? both.loads : both.arithmetic).runs;
  check(same(counts[key],both[key]) && (arithmetic || counts.heapBytes === both.heapBytes) &&
    counts.changed <= both.changed &&
    counts.changed+limit >= both.changed,'selection');
}

export function scalarEvidence({config},recipe) {
  check(config.combined && digest(recipe?.source),'recipe');
  const base = config.weighted.regions;
  const arms = new Map();
  let first;
  return ({id,pass},row) => {
    const {probe,pair:mode} = scalarArm(id);
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {publicPair:pair,placement,gather:g,planDigest,scalar:s} = p;
    const keys = Object.keys(row).filter(k => k.startsWith('rust')).sort();
    const expected = id === 'H' ? ['rustHits','rustPairCalls','rustScalar'] : ['rustHits','rustPairCalls'];
    check(count(pass) && probe === (pass === 0) && !('outlineCounts' in row) && !('privateExits' in row) &&
      !('endian' in p) && (probe ? id === (first ? 'H' : 'P') && !arms.has(id) && same(keys,expected) :
        arms.has('H') && !keys.length),'order or channels');
    checkCompiler(p.regionCompiler);
    const {proof,applied,plan,batch} = placement;
    const {tables,...original} = proof;
    check(applied === true && digest(planDigest) && digest(proof.digest) && digest(batch?.digest) &&
      batch.fragments === proof.claimed && Object.keys(placement).length === (probe ? 6 : 4),'placement');
    const edit = publicPairCandidate(pair,mode,recipe.source,batch.outputBytes);
    const installed = publicPairLayout(p,regions,base,true);
    // Earlier complete ledgers predate the post-capture join. Never mix
    // the two formats within a scene. Live runs require the join.
    const audio = row.profile?.continuity;
    const joined = audio !== undefined && Object.hasOwn(audio,'gaps');
    if (joined) checkGaps(audio);
    const inputs = {original,applied,plan,batch,planDigest,edit,helpers:g.helpers,sites:g.sites,roster:g.digest,joined};
    check(!first || same(first.inputs,inputs),'changed compiler input');
    const counts = validateEdits(id,p);
    const delta = s.added+s.marked+s.bodyBytes+s.hintBytes+s.heapBytes;
    const unmarked = installed-delta-pair.marked-pair.hintBytes-width(pair.after+pair.marked)+width(pair.after);
    const shape = {counts,installed,added:g.added,bodyBytes:s.bodyBytes,hintBytes:s.hintBytes};
    check(!arms.has(id) || same(arms.get(id),shape),'repeat');
    let result;
    if (probe) {
      verifyPlacement({...config,apply:true},{...placement,planDigest},base);
      check(scalarHits(id,row.rustPairCalls,row.rustScalar) === row.rustHits,'probe counters');
      if (id === 'P') {
        check(unmarked >= pair.after-pair.before,'direct installation');
        first = {inputs:structuredClone(inputs),unmarked,marked:pair.marked,hintBytes:pair.hintBytes};
      } else {
        check(first.marked === pair.marked && first.hintBytes === pair.hintBytes,'pair markers');
      }
      result = [...row.rustPairCalls,...(row.rustScalar ?? [])];
    } else {
      check(!('tables' in proof) && !('audit' in placement) && !('outputTables' in placement),'timing diagnostics');
      checkComposition(id,counts,arms);
    }
    if (id !== 'P') {
      // Account for possible LEB changes to code and hint section lengths
      // in affected modules, independently of FIFO helper framing.
      const bound = id === 'A' ? 1 + Number(first.hintBytes > 0) : 2*Math.min(p.modules,s.changed+1);
      check(Math.abs(first.unmarked-unmarked) <= bound &&
        Math.abs(arms.get('P').added-g.added) <= p.modules,'installed size');
    }
    arms.set(id,structuredClone(shape));
    return result;
  };
}
