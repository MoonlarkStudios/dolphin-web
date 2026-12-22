// SPDX-License-Identifier: GPL-2.0-or-later
// Compare separate CPU and counter replays. Percentages describe whole
// callers as a share of sampled thread CPU. They overlap across cohorts
// and cannot be charged to sites or converted into savings. Counts include
// probe overhead and window skew. Keep the absolute drift from each run.
import {isDeepStrictEqual as same} from 'node:util';
import {checkTransfers} from './transfers.mjs';
import {gprFlow} from './return-flow.mjs';

const names = ['A','B','D'];
const each = fn => Object.fromEntries(names.map(k => [k,fn(k)]));
const group = body => body.name.slice(0,9);
const visits = s => s.first+s.second+s.other;
const sum = (rows,fn) => rows.reduce((n,row) => n+fn(row),0);
const check = ok => { if (!ok) throw Error('Inconsistent placement profiles'); };

function index({bodies,totalMs,profile,prepared,hits}) {
  const {drift,skipped,verified,unknown,local,external,indirect} =
    checkTransfers(bodies,totalMs,profile,prepared,hits);
  const sampled = new Map(), owners = new Map();
  for (const [i,b] of bodies.entries()) {
    check(!i || bodies[i-1].ms >= b.ms);
    sampled.set(b.entry,{rank:i+1,percent:100*(b.ms/totalMs)});
  }
  for (const body of profile.bodies)
    for (const pc of body.entries) owners.set(pc,body);
  return {owners,sampled,all:profile.bodies,
    totals:{totalMs,drift,skipped,verified,unknown,local,external,indirect}};
}

// The roster and source must survive regrouping and lowering. Neither
// ranks, module names, Wasm offsets nor body sizes identify a caller.
// Overlapping blocks may have the same last instruction but unique labels.
function join(arms) {
  const direct = [], indirect = [], unverified = [];
  check(names.every(k => arms[k].all.length === arms.A.all.length));
  for (const a of arms.A.all) {
    const from = a.entries[0];
    const owners = names.map(k => arms[k].owners.get(from));
    check(owners.every(b => same(b?.entries,a.entries)) && group(owners[1]) === group(owners[2]));
    const known = owners.filter(b => b.ops);
    check(known.every(b => same(b.ops,known[0].ops) && same(b.lengths,known[0].lengths)));
    if (known.length !== names.length) {
      unverified.push(from);
      continue;
    }
    const labels = new Map();
    for (const [i,b] of owners.entries()) for (const site of b.sites) {
      const {pc,kind,target,lr} = site;
      let row = labels.get(pc);
      if (!row) {
        row = {from,kind,target,lr};
        labels.set(pc,row);
        (kind === 'direct' ? direct : indirect).push(row);
      }
      check(kind === row.kind && (kind !== 'direct' || (row.target === target && row.lr === lr)));
      row[names[i]] = site;
    }
  }
  return {direct,indirect,unverified};
}

// Count the caller once within a cohort, even when several labels match.
function exposure(arm,entries) {
  const ids = new Set(entries);
  let sampled = 0, percent = 0;
  for (const from of ids) {
    const weight = arm.sampled.get(from);
    if (weight) {
      ++sampled;
      percent += weight.percent;
    }
  }
  return {owners:ids.size,sampled,percent};
}

function excluded(arm,entries) {
  const result = {...exposure(arm,entries),skipped:0,directSites:0,invoked:0,indirectSites:0,visits:0};
  for (const from of entries) {
    const owner = arm.owners.get(from);
    result.skipped += owner.skipped;
    for (const s of owner.sites) {
      if (s.kind === 'direct') {
        ++result.directSites;
        result.invoked += s.invoked;
      } else {
        ++result.indirectSites;
        result.visits += visits(s);
      }
    }
  }
  return result;
}

// A missing marker is not an observation of zero. Report events only
// from the side with the marker, and caller CPU on both sides.
function coverage(arms,rows) {
  function only(a,b) {
    const side = rows.filter(r => r[a] && !r[b]);
    const entries = side.map(r => r.from);
    return {sites:side.length,observed:sum(side,r => r.kind === 'direct' ? r[a].invoked : visits(r[a])),
      [a]:exposure(arms[a],entries),[b]:exposure(arms[b],entries)};
  }
  const pair = (a,b) => ({lost:only(a,b),gained:only(b,a)});
  return {AtoB:pair('A','B'),BtoD:pair('B','D'),AtoD:pair('A','D')};
}

function directCounts(arm,rows,k) {
  const active = rows.filter(r => r[k].invoked);
  const total = field => sum(rows,r => r[k][field]);
  return {sites:rows.length,active:active.length,callers:exposure(arm,active.map(r => r.from)),
    invoked:total('invoked'),nested:total('nested'),resolved:total('chained'),refused:total('refused'),
    resumed:total('resumed'),redispatched:total('redispatched'),mismatched:total('mismatched'),
    propagated:total('propagated')};
}

// The first two destination slots are not frequency ordered. Require
// a single exact key, including all residual visits in the denominator.
function dominant(s) {
  const n = visits(s), weight = Math.max(s.first,s.second);
  if (n < 100000 || n-weight > Math.floor(n/100)) return null;
  return s.first > s.second ? s.target1 : s.target2;
}

function local(arm,from,target) {
  const to = arm.owners.get(target);
  return to ? group(arm.owners.get(from)) === group(to) : null;
}

// Locality here describes a destination in the module, not a successful
// lookup. The marker is after budget and direct continuation tests.
function indirectCounts(arm,rows,k) {
  const active = rows.filter(r => visits(r[k]));
  const predictable = rows.filter(r => dominant(r[k]) !== null);
  const weights = {local:0,external:0,unmapped:0};
  for (const r of predictable) {
    const s = r[k], inside = local(arm,r.from,dominant(s));
    weights[inside === null ? 'unmapped' : inside ? 'local' : 'external'] += Math.max(s.first,s.second);
  }
  return {sites:rows.length,active:active.length,callers:exposure(arm,active.map(r => r.from)),
    visits:sum(rows,r => visits(r[k])),other:sum(rows,r => r[k].other),
    predictable:{sites:predictable.length,callers:exposure(arm,predictable.map(r => r.from)),
      visits:sum(predictable,r => visits(r[k])),dominant:weights}};
}

// Select the largest observed edge per top D caller and the busiest
// sites overall. Ranks can change across arms or be absent altogether.
function leaders(arms,rows) {
  const volume = r => r.kind === 'direct' ? r.D.invoked : Math.max(r.D.first,r.D.second);
  const sorted = rows.filter(volume).sort((a,b) => volume(b)-volume(a));
  const best = new Map();
  for (const r of sorted)
    if (arms.D.sampled.has(r.from) && !best.has(r.from)) best.set(r.from,r);
  const rank = r => arms.D.sampled.get(r.from).rank;
  function describe(r) {
    const target = r.kind === 'direct' ? r.target : dominant(r.D);
    const to = arms.D.owners.get(target);
    return {local:local(arms.D,r.from,target),targetKnown:!!to,
      targetVerified:names.every(k => !!arms[k].owners.get(target)?.ops),
      ...each(k => {
        const s = r[k], caller = arms[k].sampled.get(r.from) ?? null;
        const callee = arms[k].sampled.get(to?.entries[0]) ?? null;
        if (r.kind === 'indirect')
          return {caller,callee,visits:visits(s),dominant:Math.max(s.first,s.second)};
        return {caller,callee,local:s.local,invoked:s.invoked,resolved:s.chained,
          nested:s.nested,resumed:s.resumed,mismatched:s.mismatched};
      })};
  }
  return {byCpu:[...best.values()].sort((a,b) => rank(a)-rank(b)).slice(0,5).map(describe),
    byTransfers:sorted.slice(0,5).map(describe)};
}

// Recover a specific analyzer block, including public entries that share
// a suffix. The transfer reconciliation already checked every occurrence.
function block(body,pc) {
  const i = body.entries.indexOf(pc);
  check(i >= 0);
  const n = body.lengths[i];
  const end = sum(body.lengths.slice(0,i+1),v => v);
  return body.ops.slice(end-n,end).map(([,w]) => w);
}

// D is the cumulative build. Screen for a continuation in the caller
// after a direct call to another function in the same module. Count only
// observed expected-PC returns. A return does not establish which callee
// blocks ran or that a continuation consumed any specific register.
export function localReturns({A,B,D},select) {
  const arms = {A:index(A),B:index(B),D:index(D)};
  const {direct,unverified} = join(arms);
  const d = arms.D, unknown = new Set(unverified);
  const local = direct.filter(r => r.A && r.B && r.D?.local && r.D.invoked);
  const paths = local.filter(r => {
    const caller = d.owners.get(r.from), to = d.owners.get(r.target);
    return to && caller !== to && !unknown.has(to.entries[0]) && d.owners.get(r.lr) === caller;
  });
  // Use the larger denominator when sequential counter reads straddle
  // a call. Restrict the screen to the same hot label in all three runs.
  const stable = paths.filter(r => names.every(k => {
    const s = r[k], completed = s.propagated+s.mismatched+s.resumed;
    const n = Math.max(s.invoked,completed);
    return s.invoked >= 100000 && n-s.resumed <= Math.floor(n/100);
  }));
  const callee = r => d.owners.get(r.target);
  const destination = r => callee(r).entries[0];
  const details = new Map(stable.map(r => {
    const caller = d.owners.get(r.from);
    const prefix = block(caller,r.D.pc), target = block(callee(r),r.target), next = block(caller,r.lr);
    return [r,{callerWords:prefix.length,targetBlocks:callee(r).entries.length,
      targetBlock:{words:target.length,returns:target.at(-1) === 0x4e800020},
      continuationWords:next.length,gpr:gprFlow(prefix,target,next)}];
  }));
  const leaf = stable.filter(r => details.get(r).targetBlock.returns);
  const rank = entry => d.sampled.get(entry) ?? null;
  function summarize(rows) {
    const callers = rows.map(r => r.from), targets = rows.map(destination);
    return {sites:rows.length,invoked:sum(rows,r => r.D.invoked),
      resumed:sum(rows,r => r.D.resumed),redispatched:sum(rows,r => r.D.redispatched),
      callers:exposure(d,callers),callees:exposure(d,targets),either:exposure(d,callers.concat(targets))};
  }
  function describe(r) {
    return {caller:rank(r.from),callee:rank(destination(r)),...details.get(r),
      ...each(k => {
        const {invoked,resumed,redispatched,nested,local} = r[k];
        return {invoked,resumed,redispatched,nested,local};
      })};
  }
  // Show one busy edge per sampled caller. Never multiply CPU by visits.
  function leaders(rows) {
    const top = new Map();
    for (const r of rows) if (rank(r.from) && (!top.has(r.from) || r.D.resumed > top.get(r.from).D.resumed))
      top.set(r.from,r);
    return [...top.values()].sort((a,b) => rank(a.from).rank-rank(b.from).rank).slice(0,5).map(describe);
  }
  const reuse = leaf.filter(r => {
    const {args,results} = details.get(r).gpr;
    return args || results;
  });
  const summary = {drift:each(k => arms[k].totals.drift),local:directCounts(d,local,'D'),
    paths:summarize(paths),stable:summarize(stable),plainReturn:summarize(leaf),
    gpr:{complete:summarize(leaf.filter(r => details.get(r).gpr.complete)),
      arguments:summarize(leaf.filter(r => details.get(r).gpr.args)),
      results:summarize(leaf.filter(r => details.get(r).gpr.results)),
      restoredStack:summarize(leaf.filter(r => details.get(r).gpr.stackRestored)),
      matches:summarize(reuse),leaders:leaders(reuse)},
    leaders:leaders(stable),plainLeaders:leaders(leaf)};
  // Only the opt-in selector sees private labels and source. Use the
  // same reconciled snapshot as the aggregate, with no second file read.
  if (select) select(structuredClone(leaf.map(r => ({
    caller:d.owners.get(r.from),target:callee(r),site:r.D,
    args:details.get(r).gpr.args,sampled:rank(r.from)?.percent > 0 && rank(destination(r))?.percent > 0
  }))));
  return summary;
}

export function placementCosts({A,B,D}) {
  const arms = {A:index(A),B:index(B),D:index(D)};
  const {direct,indirect,unverified} = join(arms);
  const common = r => r.A && r.B && r.D;
  const calls = direct.filter(common), links = indirect.filter(common);
  // Only stable, independently predictable keys at the same label in
  // all three runs can support a claim about destination movement.
  const stable = links.filter(r => {
    const target = dominant(r.A);
    return arms.A.owners.has(target) && target === dominant(r.B) && target === dominant(r.D);
  });
  const callsWhere = fn => each(k => directCounts(arms[k],calls.filter(r => fn(r,k)),k));
  const linksWhere = fn => each(k => indirectCounts(arms[k],stable.filter(fn),k));
  const inside = (r,k) => local(arms[k],r.from,dominant(r.A));
  return {
    totals:each(k => arms[k].totals),
    unverified:each(k => excluded(arms[k],unverified)),
    direct:{
      coverage:coverage(arms,direct),common:calls.length,
      local:callsWhere((r,k) => r[k].local),external:callsWhere((r,k) => !r[k].local),
      newlyLocal:callsWhere(r => !r.A.local && r.D.local),
      newlyExternal:callsWhere(r => r.A.local && !r.D.local),
      remaining:leaders(arms,calls.filter(r => !r.D.local)),
      grouped:leaders(arms,calls.filter(r => r.D.local))
    },
    indirect:{
      coverage:coverage(arms,indirect),common:links.length,
      observed:each(k => indirectCounts(arms[k],links,k)),
      stable:linksWhere(() => true),
      newlyLocal:linksWhere(r => !inside(r,'A') && inside(r,'D')),
      newlyExternal:linksWhere(r => inside(r,'A') && !inside(r,'D')),
      remaining:leaders(arms,stable.filter(r => !inside(r,'D'))),
      grouped:leaders(arms,stable.filter(r => inside(r,'D')))
    }
  };
}
