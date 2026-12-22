// SPDX-License-Identifier: GPL-2.0-or-later
import {isDeepStrictEqual as same} from 'node:util';
import {endianArm,endianHits} from './endian-routes.mjs';
import {checkCompiler} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {publicPairCandidate,publicPairLayout} from './public-pair-evidence.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const width = n => n < 128 ? 1 : n < 16384 ? 2 : 3;
function check(ok,stage) {
  if (!ok) throw Error('Invalid endian evidence at '+stage);
}

function validateEdits(id,{endian:e,placement:{batch,proof}}) {
  const {fragments,skipped,changed,loads,others,loadBodies,otherBodies,marked,bodyBytes,hintBytes,setupMs} = e;
  const active = id !== 'P' && id !== 'A';
  const markers = id === 'H' ? loadBodies+otherBodies : 0;
  check(e.id === id && Object.keys(e).length === 12 && skipped === 1 && fragments === batch.fragments &&
    [fragments,changed,loads,others,loadBodies,otherBodies,marked].every(count) &&
    changed < fragments && changed <= loadBodies+otherBodies && changed >= Math.max(loadBodies,otherBodies) &&
    loads >= loadBodies && others >= otherBodies && !!loads === !!loadBodies && !!others === !!otherBodies &&
    !!loads === (active && id !== 'C') && !!others === (active && id !== 'B') &&
    loads+others >= 2*changed && 28*loads+23*others <= batch.outputBytes &&
    Number.isFinite(setupMs) && setupMs >= 0,'template counts');
  check(marked >= markers*13 && marked <= markers*21 && marked%2 === markers%2 &&
    Number.isSafeInteger(bodyBytes) && Math.abs(bodyBytes) <= 2*changed && (marked || bodyBytes <= 0) &&
    Number.isSafeInteger(hintBytes) && Math.abs(hintBytes) <= (active ? 2*proof.relocations : 0),'framing');
  return {changed,loads,others,loadBodies,otherBodies};
}

// Pair imports, FIFO helpers, placement, source and pre-vector batch must
// all agree. Body and hint offset widths are observed at assembly input.
// Each affected module can also cross a code or hint section length boundary.
export function endianEvidence({config},recipe) {
  check(config.combined && digest(recipe?.source),'recipe');
  const base = config.weighted.regions;
  const arms = new Map();
  let first;
  return ({id,pass},row) => {
    const {probe,pair:mode} = endianArm(id);
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {publicPair:pair,placement,gather:g,planDigest,endian:e} = p;
    const keys = Object.keys(row).filter(k => k.startsWith('rust')).sort();
    const expected = id === 'H' ? ['rustEndian','rustHits','rustPairCalls'] : ['rustHits','rustPairCalls'];
    check(count(pass) && probe === (pass === 0) && !('outlineCounts' in row) && !('privateExits' in row) &&
      (probe ? id === (first ? 'H' : 'P') && !arms.has(id) && same(keys,expected) :
        arms.has('H') && !keys.length),'order or channels');
    checkCompiler(p.regionCompiler);
    const {proof,applied,plan,batch} = placement;
    const {tables,...original} = proof;
    check(applied === true && digest(planDigest) && digest(proof.digest) && digest(batch?.digest) &&
      batch.fragments === proof.claimed && Object.keys(placement).length === (probe ? 6 : 4),'placement');
    const edit = publicPairCandidate(pair,mode,recipe.source,batch.outputBytes);
    const installed = publicPairLayout(p,regions,base,true);
    const inputs = {original,applied,plan,batch,planDigest,edit,helpers:g.helpers,sites:g.sites,roster:g.digest};
    check(!first || same(first.inputs,inputs),'changed compiler input');
    const counts = validateEdits(id,p);
    const delta = 10*e.changed-7*e.loads-11*e.others+e.marked+e.bodyBytes+e.hintBytes;
    const unmarked = installed-delta-pair.marked-pair.hintBytes-width(pair.after+pair.marked)+width(pair.after);
    const shape = {counts,installed,added:g.added,bodyBytes:e.bodyBytes,hintBytes:e.hintBytes};
    check(!arms.has(id) || same(arms.get(id),shape),'repeat');
    let result;
    if (probe) {
      verifyPlacement({...config,apply:true},{...placement,planDigest},base);
      check(endianHits(id,row.rustPairCalls,row.rustEndian) === row.rustHits,'probe counters');
      if (id === 'P') {
        check(unmarked >= pair.after-pair.before,'direct installation');
        first = {inputs:structuredClone(inputs),unmarked,marked:pair.marked,hintBytes:pair.hintBytes};
      } else {
        check(first.marked === pair.marked && first.hintBytes === pair.hintBytes &&
          row.rustEndian.every(n => n > 0),'execution');
      }
      result = [...row.rustPairCalls,...(row.rustEndian ?? [])];
    } else {
      check(!('tables' in proof) && !('audit' in placement) && !('outputTables' in placement),'timing diagnostics');
      const both = arms.get('H').counts;
      check(id === 'D' ? same(both,counts) : Object.keys(counts).every(k => counts[k] <= both[k]),'selection');
    }
    if (id !== 'P') {
      const bound = id === 'A' ? 1 + Number(first.hintBytes > 0) : 2*Math.min(p.modules,e.changed+1);
      check(Math.abs(first.unmarked-unmarked) <= bound &&
        Math.abs(arms.get('P').added-g.added) <= p.modules,'installed size');
    }
    arms.set(id,shape);
    return result;
  };
}
