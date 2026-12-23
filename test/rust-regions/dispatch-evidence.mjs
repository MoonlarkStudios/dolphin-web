// SPDX-License-Identifier: GPL-2.0-or-later
// The private training rows determine one frozen prediction per hot
// source. Only aggregate results leave the comparison.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';

const modes = {P:'train',H:'verify',A:'control',B:'timing',C:'control',D:'timing'};
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = n => typeof n === 'string' && /^[a-f0-9]{64}$/.test(n);
const hash = recipe => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');
const empty = hash([]);
function check(ok,stage) {
  if (!ok) throw Error('Invalid dispatch evidence at '+stage);
}

export function observations(rows,predicted,dual = false) {
  check(Array.isArray(rows) && (!predicted || predicted.length === rows.length),'probe roster');
  const recipe = [];
  const classes = {singles:0,doubles:0,singleVisits:0,doubleVisits:0,singleHits:0,firstHits:0,secondHits:0};
  function record(pair,n,first,second) {
    covered += n;
    hits += first+second;
    if (pair) {
      ++classes.doubles;
      classes.doubleVisits += n;
      classes.firstHits += first;
      classes.secondHits += second;
    } else {
      ++classes.singles;
      classes.singleVisits += n;
      classes.singleHits += first;
    }
  }
  let prior = -1, visits = 0, covered = 0, hits = 0;
  for (const [i,row] of rows.entries()) {
    check(Array.isArray(row) && row.length === 7,'probe format');
    const [source,n,pc1,a,pc2,b,other] = row;
    check([source,n,pc1,a,pc2,b,other].every(count) && source > prior && !(source&3) &&
      Math.max(source,pc1,pc2) <= 0xffff_ffff && n === a+b+other,'probe counts');
    prior = source;
    visits += n;
    if (predicted) {
      const pair = dual && predicted[i].length === 3;
      check(source === predicted[i][0] && !pc1 && !pc2 && (pair || !b),'verification counters');
      record(pair,n,a,b);
      continue;
    }
    // A PC can be zero. Slots may also have been populated before the
    // window even when their count did not advance during the window.
    check(!(a && b && pc1 === pc2),'duplicate target');
    const best = Math.max(a,b);
    // The integer threshold is ceil(9*n/10) without a large product.
    const threshold = n-Math.floor(n/10);
    if (n >= 100000 && (best >= threshold || dual && a+b >= threshold)) {
      const pair = best < threshold;
      const [first,second] = a > b || a === b && pc1 < pc2 ? [pc1,pc2] : [pc2,pc1];
      recipe.push(pair ? [source,first,second] : [source,first]);
      record(pair,n,best,pair ? Math.min(a,b) : 0);
    }
  }
  check(count(visits),'visit total');
  const predictions = predicted?.length ?? recipe.length;
  return {recipe,summary:{sites:rows.length,visits,predictions,covered,hits,...(dual && classes)}};
}

export function selectDispatch(rows,dual = false) {
  return observations(rows,undefined,dual).recipe;
}

export function dispatchEvidence({config}) {
  const {codeBytes,bytes} = config.weighted.regions;
  let training, verified, dispatchGrowth, gatherGrowth;
  const sizes = new Map();
  return ({id,pass},row) => {
    const probe = id === 'P' || id === 'H';
    const gather = id === 'C' || id === 'D';
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {dispatchExit:d,gather:g,placement} = p;
    checkCompiler(p.regionCompiler);
    check(config.combined && typeof id === 'string' && Object.hasOwn(modes,id) &&
      count(pass) && probe === (pass === 0) && d?.mode === modes[id] && d.modules === p.modules &&
      [d.roster,d.sources,d.recipe,d.candidate].every(digest) &&
      [d.sites,d.skipped,d.local,d.external,d.added].every(count) && d.sites > 0 &&
      d.sites+d.skipped === placement.proof.claimed && d.local+d.external <= d.sites &&
      (d.mode === 'control' ? d.added === 0 : d.added > 0),'dispatcher binding');
    check(g?.link === 1 && g.mode === (gather ? 'timing' : 'control') &&
      g.modules === p.modules && g.bytes === p.codeBytes && digest(g.digest) &&
      count(g.helpers) && g.helpers > 0 && g.helpers <= 3*g.modules &&
      count(g.sites) && g.sites >= g.helpers && count(g.added) &&
      (gather ? g.added > g.helpers : g.added === 0),'gather binding');
    const growth = d.added+g.added;
    check(count(p.codeBytes) && count(p.bytes) && p.codeBytes === codeBytes+growth &&
      p.bytes === bytes+growth && regions.bytes === p.codeBytes &&
      regions.installed === p.modules && regions.mapped === p.entries &&
      ['declined','invalid','stale'].every(k => p[k] === 0) &&
      ['rust','blockInputs','call','study','outline','chainStub','insertion'].every(k => !(k in p)),
      'installation');
    const {proof,plan,applied,batch} = placement;
    const {tables,...original} = proof;
    const base = {...p,codeBytes,bytes};
    const inputs = {original,plan,applied,batch,planDigest:p.planDigest,roster:d.roster,
      sources:d.sources,sites:d.sites,skipped:d.skipped,gather:[g.digest,g.helpers,g.sites]};
    check(batch?.fragments === proof.claimed && (!training || same(inputs,training.inputs)),
      'changed placement, batch or roster');
    const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
    const target = {recipe:d.recipe,candidate:d.candidate,local:d.local,external:d.external};
    if (probe) {
      check(!verified && id === (training ? 'H' : 'P') && diagnostics.length === 2 &&
        diagnostics.includes('rustHits') && diagnostics.includes('rustDispatch'),'probe order or channels');
      verifyPlacement({...config,apply:true},{...placement,planDigest:p.planDigest},base);
      const {recipe,summary} = observations(row.rustDispatch,training?.recipe);
      check(summary.visits === row.rustHits && summary.hits > 0,'execution');
      if (!training) {
        check(summary.sites === d.sites && d.sources === hash(row.rustDispatch.map(r => r[0])) &&
          d.recipe === empty && d.candidate === empty &&
          !d.local && !d.external,'training');
        training = {recipe,inputs:structuredClone(inputs)};
      } else {
        check(d.recipe === hash(training.recipe) && d.candidate !== empty &&
          d.local+d.external === summary.predictions,'prediction binding');
        verified = {target,added:d.added};
      }
      return {...summary,local:d.local,external:d.external};
    }
    check(verified && same(verified.target,target) && !diagnostics.length && !('tables' in proof) &&
      !('audit' in placement) && !('outputTables' in placement) &&
      Object.entries(config.weighted.regions).every(([k,v]) => base[k] === v) &&
      (!sizes.has(id) || sizes.get(id) === growth),'timing receipt');
    // Dispatcher growth is measured first. The code section's size LEB
    // can cross a boundary at a different point after inserting a guard.
    if (d.added) check(d.added < verified.added &&
      (dispatchGrowth === undefined || dispatchGrowth === d.added),'dispatcher size');
    if (gather) check(gatherGrowth === undefined || Math.abs(gatherGrowth-g.added) <= p.modules,
      'gather framing');
    if (d.added) dispatchGrowth = d.added;
    if (gather) gatherGrowth ??= g.added;
    sizes.set(id,growth);
  };
}
