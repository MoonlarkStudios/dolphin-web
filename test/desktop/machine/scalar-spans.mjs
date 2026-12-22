// SPDX-License-Identifier: GPL-2.0-or-later
// Measure the reach of a straight-line scalar backend. Never divide a
// function's CPU between its blocks in proportion to block starts.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {blockClassifier} from './block-classifier.mjs';
import {countSequence,retained} from './fallback-census.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
function check(ok) {
  if (!ok) throw Error('Invalid scalar span evidence');
}

export function scalarClassifier() {
  return blockClassifier('scalar_spans',(start,length,loads,stores,bases,inputs,outputs,arithmeticOutputs,forwarded,
    products,localFactors,loadedFactors,localPairs,fused,localFused,flagWrites,loadAfterStore,readOnlyLength) => {
    const math = length-loads-stores, writes = loads+math;
    check(math > 0 && bases <= Math.min(31,loads+stores) && (!bases === !(loads+stores)) &&
      inputs <= 32 && outputs > 0 && outputs <= Math.min(32,writes) &&
      arithmeticOutputs <= Math.min(math,outputs) && outputs-arithmeticOutputs <= loads &&
      forwarded+inputs <= 2*math+fused+stores && localFactors <= products && products <= math &&
      loadedFactors <= localFactors && (!loadedFactors || loads) && localPairs <= localFactors &&
      localFused <= Math.min(localPairs,fused) && fused <= products && flagWrites <= products &&
      (loadAfterStore === 0 || loadAfterStore === 1 && loads && stores) &&
      (readOnlyLength === 0 || (readOnlyLength === length-stores && readOnlyLength <= 64 &&
        loads && math >= 2 && !loadAfterStore && localFused === fused)));
    return {start,length,math,loads,stores,bases,inputs,outputs,forwarded,
      products,localFactors,loadedFactors,localPairs,fused,localFused,flagWrites,loadAfterStore:!!loadAfterStore,
      overwritten:writes-outputs,overwrittenMath:math-arithmeticOutputs,readOnlyLength};
  });
}

// The guard budget is a research choice. Limiting live inputs does
// not establish their values, and a base count is not a RAM proof.
const multiple = s => s.math >= 2;
const ordered = s => multiple(s) && !s.loadAfterStore;
const guarded = s => ordered(s) && s.inputs <= 2 && s.bases <= 4;
const screens = {
  all:() => true,
  multiple,
  ordered,
  local:s => ordered(s) && !s.inputs,
  guarded,
  entry:s => guarded(s) && !s.start,
  readOnly:s => guarded(s) && !s.stores,
  entryReadOnly:s => guarded(s) && !s.stores && !s.start,
  entryLocal:s => guarded(s) && !s.stores && !s.start && !s.inputs,
  repeated:s => guarded(s) && s.math >= 4
};

const weighted = ['math','loads','stores','forwarded','overwritten','overwrittenMath','products','localFactors',
  'loadedFactors','localPairs','fused','localFused','flagWrites'];
const total = (a,b) => {
  check(count(b) && count(a+b));
  return a+b;
};

// The pinned emitter starts the successful arm with two f64.store
// instructions from scratch local 40, addressed from state local 0.
// Only recognize an exact prefix at a decoded instruction boundary.
export function scalarStores(word,arm) {
  if (word >>> 26 !== 59 || !arm || arm.constantTrue) return false;
  const offset = 160+16*(word >>> 21 & 31);
  const store = at => [32,0,32,40,57,3,128 | (at & 127),at >>> 7];
  return [...store(offset),...store(offset+8)].every((byte,i) => arm.then[i] === byte);
}

// The MSR check is constant true in these regions. Its else contains
// the source word and PC. Inspect the sibling then arm for the exact
// Force25BitNonDenormal sequence on the scalar factor scratch local.
export function scalarRounding(word,arm) {
  const xo = word >>> 1 & 31;
  if (word >>> 26 !== 59 || word & 1 || !arm?.constantTrue || (xo !== 25 && xo < 28)) return false;
  const multiply = xo === 25;
  const pattern = [0x20,multiply ? 40 : 44,0xbd,0x22,4,0x42,0x80,0x80,0x80,0x40,
    0x83,0x20,4,0x42,0x80,0x80,0x80,0xc0,0,0x83,0x7c,0xbf,...(multiply ? [0xa2] : [0x21,44])];
  return countSequence(arm.then,pattern) === 1;
}

// Count static references only. One operation can have several ways to
// reach the helper. No reference says whether any call actually ran.
export function scalarSites(sites,entry,words,{start,length,math}) {
  let operations = 0, references = 0, covered = 0, splitHints = 0, hinted = 0;
  let unreachable = 0, published = 0, rounded = 0;
  for (let i = start;i < start+length;++i) {
    if (words[i] >>> 26 !== 59) continue;
    ++operations;
    const pc = entry+4*i;
    let found = 0, cold = 0, rounding = 0, stores = false;
    for (const site of sites) {
      if (site.pc !== pc) continue;
      check(site.word === words[i] && site.math);
      ++references;
      ++found;
      if (site.hinted) ++cold;
      if (site.unreachable) ++unreachable;
      if (site.stores) stores = true;
      if (site.rounding) ++rounding;
    }
    if (found) ++covered;
    if (found === 2 && cold === 1) ++splitHints;
    if (stores) ++published;
    if (rounding === 1 && found === 2 && stores) ++rounded;
    hinted += cold;
  }
  check(operations === math);
  return {covered,references,splitHints,hinted,unreachable,published,rounded};
}

export function retainedScalar({profile,folder}) {
  const byOwner = new Map(), helpers = new WeakMap();
  function collect(block,site,hinted,arm) {
    if (!block) return;
    if (!helpers.has(block)) helpers.set(block,[]);
    helpers.get(block).push({...site,hinted,unreachable:arm?.constantTrue,stores:scalarStores(site.word,arm),
      rounding:scalarRounding(site.word,arm)});
  }
  const load = digest => readFileSync(join(folder,digest+'.wasm'));
  for (const {body,sites:{blocks}} of retained(profile.bodies,load,false,collect)) {
    check(!byOwner.has(body.id) && blocks.length === body.entries.length);
    byOwner.set(body.id,{blocks,entries:body.entries});
  }
  return ({id,ordinal,words},span) => {
    const owner = byOwner.get(id);
    if (!owner) return null;
    check(ordinal < owner.blocks.length);
    return scalarSites(helpers.get(owner.blocks[ordinal]) ?? [],owner.entries[ordinal],words,span);
  };
}

function nativeCoverage(labels,native) {
  let nativeBlocks = 0, nativeTicks = 0, crossingTicks = 0;
  // Count a native block just once even if several labels match.
  for (const {ticks,parts} of native) {
    if (!parts.some(p => labels.has(p.id+'/'+p.ordinal))) continue;
    ++nativeBlocks;
    nativeTicks = total(nativeTicks,ticks);
    if (parts.some(p => p.id !== parts[0].id)) crossingTicks = total(crossingTicks,ticks);
  }
  return {nativeBlocks,nativeTicks,crossingTicks};
}

function summarize(selected,native) {
  const owners = new Map(), labels = new Set();
  const totals = Object.fromEntries(weighted.map(k => [k,0]));
  let starts = 0, spans = 0;
  for (const {row:{id,ordinal,percent,visits},matches} of selected) {
    if (!matches.length) continue;
    owners.set(id,percent);
    labels.add(id+'/'+ordinal);
    starts = total(starts,visits);
    spans = total(spans,matches.length);
    for (const s of matches) for (const k of weighted)
      totals[k] = total(totals[k],s[k]*visits);
  }
  const percent = [...owners.values()].reduce((a,b) => a+b,0);
  check(percent <= 100.001);
  return {owners:owners.size,percent,blocks:labels.size,starts,spans,...totals,...nativeCoverage(labels,native)};
}

// Require one observation per entry and one weight per owner in each
// capture. Unmatched history must never count as a zero-hit observation.
export function scalarRows(rows) {
  const seen = new Set(), weight = new Map(), reached = [];
  let missing = 0, cold = 0;
  for (const row of rows) {
    const {id,ordinal,percent,matched,visits} = row;
    const key = id+'/'+ordinal;
    check(count(id) && count(ordinal) && !seen.has(key) && count(visits) && typeof matched === 'boolean' &&
      Number.isFinite(percent) && percent >= 0 && percent <= 100 && (!weight.has(id) || weight.get(id) === percent));
    weight.set(id,percent);
    seen.add(key);
    if (!matched) {
      check(visits === 0);
      ++missing;
      continue;
    }
    if (!visits) {
      ++cold;
      continue;
    }
    reached.push(row);
  }
  return {missing,cold,reached};
}

export function scalarExposure(candidates) {
  const {owners,percent,blocks,starts,math,overwritten} = summarize(
    candidates.map(({row,span}) => ({row,matches:[span]})),[]);
  return {owners,percent,blocks,starts,math,overwritten};
}

export function scalarCosts(rows,classify,native,lookup = () => null,onLeading) {
  const eligible = [], candidates = [];
  const factors = [];
  const rounding = {eligible:0,unavailable:0,incomplete:0,verified:0,products:0};
  const windows = [];
  const evidenceCounts = {eligible:0,unavailable:0,incomplete:0};
  const retained = {spans:0,math:0,covered:0,references:0,splitHints:0,hinted:0,unreachable:0,published:0,
    overwrittenMath:0,weightedOverwrittenMath:0};
  for (const {ticks,parts} of native)
    check(count(ticks) && parts.length > 0 && parts.every(p => count(p.id) && count(p.ordinal)));
  const {missing,cold,reached} = scalarRows(rows);
  for (const row of reached) {
    const {words,visits} = row;
    const spans = classify(words);
    eligible.push({row,spans});
    const evidence = new Map();
    for (const s of spans) {
      if (guarded(s) || s.localFactors || (s.readOnlyLength && s.overwrittenMath)) evidence.set(s,lookup(row,s));
    }
    // The Rust planner supplies aggregate source provenance. Require
    // every product to have its own rounding witness before attributing
    // any local-factor opportunity to the span.
    const verified = [];
    for (const s of spans) {
      if (!s.localFactors) continue;
      ++rounding.eligible;
      const sites = evidence.get(s);
      if (!sites) ++rounding.unavailable;
      else if (sites.rounded !== s.products) ++rounding.incomplete;
      else {
        ++rounding.verified;
        rounding.products = total(rounding.products,s.products);
        verified.push(s);
      }
    }
    factors.push({row,matches:verified});
    // Keep the old screen unchanged. Only the arithmetic before terminal
    // stores is in scope here. Verify actual lane publications, and exclude
    // the stores' operands and bases from the prospective replacement.
    const matches = [];
    for (const s of spans) {
      if (!s.readOnlyLength || !s.overwrittenMath) continue;
      ++evidenceCounts.eligible;
      const sites = evidence.get(s);
      if (!sites) {
        ++evidenceCounts.unavailable;
        continue;
      }
      check(count(sites.published) && sites.published <= s.math);
      if (sites.published !== s.math) {
        ++evidenceCounts.incomplete;
        continue;
      }
      const [body] = classify(words.slice(s.start,s.start+s.readOnlyLength));
      check(body && !body.start && body.length === s.readOnlyLength && body.math === s.math &&
        !body.inputs && !body.stores && body.overwrittenMath === s.overwrittenMath);
      matches.push({...body,inside:s.start > 0,beforeStore:s.stores > 0});
    }
    windows.push({row,matches});
    for (const s of spans.filter(guarded)) {
      const sites = evidence.get(s);
      if (sites) {
        ++retained.spans;
        retained.math = total(retained.math,s.math);
        if (sites.published === s.math) {
          retained.overwrittenMath = total(retained.overwrittenMath,s.overwrittenMath);
          retained.weightedOverwrittenMath = total(retained.weightedOverwrittenMath,s.overwrittenMath*visits);
        }
        for (const key of ['covered','references','splitHints','hinted','unreachable','published'])
          retained[key] = total(retained[key],sites[key]);
      }
      candidates.push({row,span:s,sites});
    }
  }
  const result = {missing,cold,reached:eligible.length,retained};
  const products = filter => summarize(factors.map(({row,matches}) =>
    ({row,matches:matches.filter(filter)})),native);
  result.rounding = {evidence:rounding,all:products(() => true),
    paired:products(s => s.localPairs > 0),fused:products(s => s.localFused > 0)};
  function exposure(filter) {
    return summarize(windows.map(({row,matches}) => ({row,matches:matches.filter(filter)})),native);
  }
  result.windows = {
    evidence:evidenceCounts,
    all:exposure(() => true),
    interior:exposure(s => s.inside),
    beforeStore:exposure(s => s.beforeStore),
    fused:exposure(s => s.fused > 0),
    simple:exposure(s => !s.fused)
  };
  for (const [name,filter] of Object.entries(screens)) {
    const selected = eligible.map(({row,spans}) => ({row,matches:spans.filter(filter)}));
    result[name] = summarize(selected,native);
  }
  // Show both dimensions separately. Do not multiply time by frequency.
  function describe({row:{id,ordinal,percent,visits,words},span,sites}) {
    const {start,loadAfterStore,...counts} = span;
    return {percent,visits,atEntry:start === 0,operations:words.length,...counts,sites,
      ...nativeCoverage(new Set([id+'/'+ordinal]),native)};
  }
  const work = (a,b) => b.span.math*b.row.visits-a.span.math*a.row.visits;
  const byCpu = (a,b) => b.row.percent-a.row.percent || work(a,b);
  const frequent = candidates.toSorted(work).slice(0,3);
  result.frequent = frequent.map(describe);
  if (frequent.length) onLeading?.(frequent[0]);
  const owners = new Set();
  result.hotOwners = [];
  for (const c of candidates.filter(c => c.row.visits >= 100000).sort(byCpu)) {
    if (owners.has(c.row.id)) continue;
    owners.add(c.row.id);
    result.hotOwners.push(describe(c));
    if (owners.size === 3) break;
  }
  return result;
}
