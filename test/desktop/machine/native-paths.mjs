// SPDX-License-Identifier: GPL-2.0-or-later
// Offline only. Compare JIT64's recorded analyzer order to complete
// browser blocks. A CPU sample can land anywhere in either function.
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {linkedTarget} from './branch-recipe.mjs';
import {leadingTriples} from './load-selection.mjs';
import {blockReports,placementBlocks} from './placement-blocks.mjs';
import {checkModules,load} from './compare.mjs';
import {nativeWeights} from './weights.mjs';
import {spanClassifier} from './word-spans.mjs';

function check(ok) {
  if (!ok) throw Error('Invalid native path evidence');
}

// The transfer reader validates source PCs, words, cuts, uniqueness
// and branch placement. Entries can share an instruction suffix. Only
// look up a new entry after consuming the entire current block.
export function partitionNative(bodies) {
  const labels = new Map();
  for (const [id,{entries,lengths,ops}] of bodies.entries()) {
    let offset = 0;
    if (ops !== null) check(lengths.length === entries.length);
    for (const [ordinal,pc] of entries.entries()) {
      check(!labels.has(pc));
      if (ops === null) {
        labels.set(pc,null);
        continue;
      }
      const length = lengths[ordinal];
      check(Number.isSafeInteger(length) && length > 0 && offset+length <= ops.length);
      labels.set(pc,{id,ordinal,length,offset});
      offset += length;
    }
    if (ops !== null) check(offset === ops.length);
  }
  return ({pc,ops}) => {
    if (!ops.length || pc !== ops[0][0]) return null;
    const segments = [];
    for (let start=0;start<ops.length;) {
      const label = labels.get(ops[start][0]);
      if (!label || start+label.length > ops.length) return null;
      const {id,ordinal,length,offset} = label;
      const body = bodies[id];
      for (let i=0;i<length;++i) {
        const [at,word] = ops[start+i];
        if (at !== body.entries[ordinal]+4*i || body.ops[offset+i][0] !== at ||
            body.ops[offset+i][1] !== word) return null;
      }
      segments.push({id,ordinal,start,length});
      start += length;
    }
    return segments;
  };
}

// Single-entry addis from literal zero, lwz overwriting that same
// nonzero address register, blr. Screen only the static address, never
// assume the value, mapping, access permission or a successful return.
export function literalLoad({entries,ops}) {
  if (entries.length !== 1 || ops?.length !== 3) return false;
  const [upper,load,ret] = ops.map(([,word]) => word);
  const reg = upper>>>21 & 31;
  const address = ((upper<<16)+(load<<16>>16))>>>0;
  return upper>>>26 === 15 && !(upper>>>16 & 31) && reg !== 0 &&
    load>>>26 === 32 && (load>>>16 & 31) === reg && (load>>>21 & 31) === reg &&
    ret === 0x4e800020 && !(address%4) && address >= 0x80000000 && address < 0x81800000;
}

// Match source occurrences, never just addresses. A direct call inside
// several native blocks still has only one set of browser counters.
export function pathCoverage(bodies,blocks,samples,totalMs,selected = [],onTrips,onPath) {
  const partition = partitionNative(bodies);
  const paths = {unmatched:[],single:[],internal:[],crossing:[]};
  const calls = new Map(), targets = selected.map(() => []);
  const byId = new Map(samples.map(({id,ms},i) => [id,{rank:i+1,percent:100*ms/totalMs}]));
  const boundaries = {call:0,blr:0,adjacent:0,other:0};
  for (const native of blocks) {
    const parts = partition(native);
    const ids = new Set(parts?.map(p => p.id));
    const category = !parts ? 'unmatched' : parts.length === 1 ? 'single' :
      ids.size === 1 ? 'internal' : 'crossing';
    const ticks = native.near.samples+native.far.samples;
    paths[category].push({ids,ticks});
    if (!parts) continue;
    onPath?.({parts,ticks});
    const {ops} = native;
    for (const [i,{id,ordinal}] of selected.entries()) {
      const found = parts.filter(p => p.id === id && p.ordinal === ordinal);
      if (found.length) targets[i].push({ops:ops.length,blocks:parts.length,owners:ids.size,
        starts:found.map(p => p.start),ticks});
    }
    for (let i=1;i<parts.length;++i) {
      const from = parts[i-1], to = parts[i];
      if (from.id === to.id) continue;
      const [pc,word] = ops[to.start-1], [target] = ops[to.start];
      if (linkedTarget(word,pc) !== target) {
        if (word === 0x4e800020) ++boundaries.blr;
        else if (pc+4 === target) ++boundaries.adjacent;
        else ++boundaries.other;
        continue;
      }
      ++boundaries.call;
      const owner = bodies[from.id], label = owner.entries[from.ordinal];
      const site = owner.sites.find(s => s.pc === label);
      check(!site || (site.kind === 'direct' && site.target === target));
      const row = calls.get(label) ?? {from:from.id,to:to.id,length:to.length,site,returns:false};
      // One complete callee block, unconditional blr, followed by
      // the caller's exact continuation in the same JIT64 source.
      if (parts[i+1]?.id === from.id && ops[to.start+to.length-1][1] === 0x4e800020 &&
          ops[parts[i+1].start][0] === ((pc+4)>>>0)) row.returns = true;
      calls.set(label,row);
    }
  }
  function owners(ids) {
    const unique = [...new Set(ids)].filter(id => byId.has(id));
    return {sampled:unique.length,percent:unique.reduce((n,id) => n+byId.get(id).percent,0)};
  }
  const groups = {};
  for (const [name,list] of Object.entries(paths)) {
    groups[name] = {blocks:list.length,ticks:list.reduce((n,r) => n+r.ticks,0),
      ...(name !== 'unmatched' && owners(list.flatMap(r => [...r.ids])))};
  }
  const sites = [...calls.values()];
  function summarize(rows) {
    const counted = rows.filter(r => r.site);
    const sum = fn => counted.reduce((n,r) => n+fn(r.site),0);
    return {sites:rows.length,missing:rows.length-counted.length,
      invoked:sum(s => s.invoked),capped:sum(s => s.capped),local:sum(s => s.local ? s.invoked : 0),
      chained:sum(s => s.chained),refused:sum(s => s.refused),
      resumed:sum(s => s.resumed),nested:sum(s => s.nested),propagated:sum(s => s.propagated),
      mismatched:sum(s => s.mismatched),redispatched:sum(s => s.redispatched),
      callers:owners(rows.map(r => r.from)),
      callees:owners(rows.map(r => r.to)),either:owners(rows.flatMap(r => [r.from,r.to]))};
  }
  const reached = sites.filter(r => r.site?.invoked > 0);
  const frequent = reached.filter(r => r.site.invoked >= 100_000);
  const trips = frequent.filter(r => r.returns);
  onTrips?.(trips);
  const top = frequent.filter(r => byId.has(r.from)).map(({from,to,length,site,returns}) => ({
    ...byId.get(from),callee:byId.get(to) ?? null,length,returns,local:site.local,
    invoked:site.invoked,resumed:site.resumed,nested:site.nested
  })).sort((a,b) => a.rank-b.rank || b.invoked-a.invoked).slice(0,5);
  return {groups,boundaries,all:summarize(sites),reached:summarize(reached),frequent:summarize(frequent),
    roundTrip:summarize(trips),
    literal:summarize(frequent.filter(r => r.returns && literalLoad(bodies[r.to]))),top,targets};
}

export function nativePaths([native,placed,original,multi,scene],observe,scalar) {
  check(!!multi);
  const classify = spanClassifier();
  let build;
  const args = [placed,...(scene === undefined ? [] : [scene]),original,multi];
  return blockReports(args,(control,probe,prior,counters) => {
    const {scene,rows,skipped,drift} = placementBlocks(control,probe,prior,counters);
    checkModules(control);
    const {profile,row,guest} = load(native,'native',scene);
    build ??= row.build;
    check(build === row.build && row.inputs === control.row.inputs &&
      row.cpus === control.row.cpus && same(row.siblings,control.row.siblings));
    compareGuest(guest,control.guest);
    const {ticks,near,far,unmatched,overruns} = nativeWeights(profile,guest.cpuMs);
    const selected = leadingTriples(rows,classify);
    let trips;
    const matched = [];
    const coverage = pathCoverage(probe.profile.bodies,profile.blocks,control.profile.bodies,
      control.guest.thread.all.cpuMs,selected,rows => { trips = rows; },
      scalar ? path => matched.push(path) : undefined);
    check(Object.values(coverage.groups).reduce((n,r) => n+r.ticks,0) === near+far);
    const result = {scene,ticks,attributed:near+far,unmatched,overruns,skipped,drift,...coverage};
    if (scalar) result.scalar = scalar(rows,matched,control);
    observe?.(control,probe,result,trips);
    return result;
  },true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const trace = args[0] === '--inline', copies = args[0] === '--copies';
    const code = args[0] === '--scalar-code';
    const scalar = code || args[0] === '--scalar';
    if (trace || copies || scalar) args.shift();
    const out = (trace || code) && args.shift();
    check([4,5].includes(args.length) && (!(trace || code) || (out && args.length === 5)));
    let caller, leading;
    const screen = copies && (await import('./call-registers.mjs')).registerScreen();
    let evaluate;
    if (scalar) {
      const {scalarClassifier,scalarCosts,retainedScalar} = await import('./scalar-spans.mjs');
      const classify = scalarClassifier();
      evaluate = (rows,matched,control) => scalarCosts(rows,classify,matched,retainedScalar(control),
        code ? candidate => { leading = [control,candidate]; } : undefined);
    }
    const rows = nativePaths(args,trace ? (control,probe,{top}) => {
      caller = [control,probe,top[0].rank];
    } : copies ? (control,probe,result,trips) => {
      result.copies = screen(control,probe,trips);
    } : undefined,evaluate);
    if (trace) {
      const {callerInlining} = await import('./path-inlining.mjs');
      rows[0].inlining = await callerInlining(out,...caller);
    }
    if (code) {
      check(leading);
      const {scalarCode} = await import('./scalar-code.mjs');
      rows[0].scalar.code = await scalarCode(out,...leading);
    }
    for (const result of rows) console.log(JSON.stringify(result));
  } catch {
    console.error('Cannot verify native paths. Expected [--inline OUT | --copies | --scalar | --scalar-code OUT] NATIVE PLACED ORIGINAL MULTI [SCENE].');
    process.exitCode = 1;
  }
}
