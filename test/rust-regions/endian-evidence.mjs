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

function validateEdits(id,{endian:e,placement:{batch,proof}},firstPass) {
  const {fragments,skipped,changed,loads,others,loadBodies,otherBodies,marked,bodyBytes,hintBytes,setupMs} = e;
  const active = id !== 'P' && id !== 'A';
  const vectorBodies = firstPass ? e.vectorBodies : changed;
  const edits = firstPass === 'bias' ? e.biases : firstPass ? e.lanes : 0;
  const bodies = firstPass === 'bias' ? e.biasBodies : firstPass ? e.laneBodies : 0;
  const witnesses = firstPass ? bodies+vectorBodies : loadBodies+otherBodies;
  const markers = id === 'H' ? witnesses : 0;
  check(e.id === id && Object.keys(e).length === (firstPass ? 15 : 12) && skipped === 1 && fragments === batch.fragments &&
    [fragments,changed,loads,others,loadBodies,otherBodies,marked].every(count) &&
    [edits,bodies,vectorBodies].every(count) && edits >= bodies && !!edits === !!bodies &&
    !!edits === (!!firstPass && active && id !== 'C') && changed < fragments &&
    changed <= bodies+vectorBodies && changed >= Math.max(bodies,vectorBodies) &&
    vectorBodies <= loadBodies+otherBodies && vectorBodies >= Math.max(loadBodies,otherBodies) &&
    loads >= loadBodies && others >= otherBodies && !!loads === !!loadBodies && !!others === !!otherBodies &&
    !!loads === (active && id !== (firstPass ? 'B' : 'C')) && !!others === (active && id !== 'B') &&
    loads+others >= 2*vectorBodies && 28*loads+23*others+(firstPass === 'bias' ? 35 : 16)*edits <= batch.outputBytes &&
    Number.isFinite(setupMs) && setupMs >= 0,'template counts');
  check(marked >= markers*13 && marked <= markers*21 && marked%2 === markers%2 &&
    Number.isSafeInteger(bodyBytes) && Math.abs(bodyBytes) <= 2*changed && (marked || bodyBytes <= 0) &&
    Number.isSafeInteger(hintBytes) && Math.abs(hintBytes) <= (active ? 2*proof.relocations : 0),'framing');
  if (firstPass === 'bias' && id === 'B')
    check(bodyBytes === 0 && hintBytes <= 0 && hintBytes >= -edits,'fixed width');
  return {changed,loads,others,loadBodies,otherBodies,edits,bodies,vectorBodies};
}

// The combined arm must keep all edits
// from each individual arm even when they occur in the same body.
function checkComposition(id,counts,both) {
  const first = id === 'B' || id === 'D', swap = id === 'C' || id === 'D';
  for (const key of ['edits','bodies'])
    check(counts[key] === (first ? both[key] : 0),'first pass selection');
  for (const key of ['loads','others','loadBodies','otherBodies','vectorBodies'])
    check(counts[key] === (swap ? both[key] : 0),'reversal selection');
  check(id !== 'D' || counts.changed === both.changed,'combined coverage');
}

// Pair imports, FIFO helpers, placement, source and pre-vector batch must
// all agree. Body and hint offset widths are observed at assembly input.
// Each affected module can also cross a code or hint section length boundary.
export function endianEvidence({config},recipe,firstPass) {
  check([undefined,'lanes','bias'].includes(firstPass),'first pass');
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
    const counts = validateEdits(id,p,firstPass);
    const saved = firstPass === 'lanes' ? 5*counts.edits : 0;
    const delta = 10*counts.vectorBodies-7*e.loads-11*e.others-saved+e.marked+e.bodyBytes+e.hintBytes;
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
      if (firstPass) checkComposition(id,counts,both);
      else check(id === 'D' ? same(both,counts) : Object.keys(counts).every(k => counts[k] <= both[k]),'selection');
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
