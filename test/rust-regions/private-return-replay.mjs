// SPDX-License-Identifier: GPL-2.0-or-later
// Offline only. Rebuild both public bodies before testing one call at a
// time. Never run captured guest instructions or emit their identifiers.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {recoverSource} from '../desktop/machine/checkpoint-source.mjs';
import {checkModules} from '../desktop/machine/compare.mjs';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {blockReports,placementBlocks} from '../desktop/machine/placement-blocks.mjs';
import {verifyRow} from '../desktop/machine/placement-replay.mjs';
import {analysisHeap,checkEstimateRelocations} from './linked-tables.mjs';
import {linkedBytes} from './paired-replay.mjs';
import {BatchPipeline} from './pipeline.js';
import {matchReference} from './placement-match.mjs';
import {verifiedStudy} from './placement-study.mjs';
import {privateReturnBuilder} from './private-return.js';
import {verifyReturnGroup} from './private-return-link.mjs';
import {contiguousSource,localCalls,verifyPacket} from './replay-source.mjs';
import {directWorkerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const prefix = b => b.name.slice(0,10);
const sum = (rows,read) => rows.reduce((n,r) => n+read(r),0);
function check(ok,phase) {
  if (!ok) throw Error('Return replay failed at '+phase);
}

// Capped calls do not enter the private copy. A resume that redispatches
// did not take the direct gate.
export function returnSites(bodies) {
  const labels = new Map(), sites = [];
  let unbalanced = 0;
  for (const [id,b] of bodies.entries()) for (const entry of b.entries) {
    check(!labels.has(entry),'ownership');
    labels.set(entry,id);
  }
  for (const [caller,b] of bodies.entries()) for (const site of b.sites) {
    if (site.kind !== 'direct' || !site.local) continue;
    const {pc,lr,target,invoked,resumed,mismatched,propagated,redispatched} = site;
    const callee = labels.get(target);
    check(labels.get(pc) === caller && callee !== undefined && prefix(b) === prefix(bodies[callee]) &&
      [invoked,resumed,mismatched,propagated,redispatched].every(n => Number.isSafeInteger(n) && n >= 0),'counters');
    // placementBlocks bounds aggregate snapshot drift. Even one call in
    // flight disqualifies this particular edge from the experiment.
    if (resumed < redispatched || invoked !== resumed+mismatched+propagated) {
      ++unbalanced;
      continue;
    }
    const hits = resumed-redispatched;
    if (hits < 100_000 || hits*100 < invoked*99) continue;
    const to = bodies[callee];
    const eligible = callee !== caller && labels.get(lr) === caller && !!b.ops?.length &&
      to.entries.length === 1 && to.ops?.at(-1)?.[1] === 0x4e800020;
    sites.push({caller,callee,pc,hits,eligible:!!eligible});
  }
  return {sites:sites.sort((a,b) => b.hits-a.hits || a.pc-b.pc),unbalanced};
}

// Charge each sampled owner once even if it plays the opposite role
// on another edge. This includes work unrelated to the call itself.
export function returnExposure(sites,weights) {
  const roles = new Set(sites.flatMap(s => [s.caller,s.callee]));
  const cpu = sum([...roles],id => weights.get(id) ?? 0);
  return {sites:sites.length,resumes:sum(sites,s => s.hits),owners:roles.size,
    sampledOwners:[...roles].filter(id => weights.has(id)).length,ownerPercent:+cpu.toFixed(3)};
}

function fits(body) {
  const start = body.entries[0];
  return body.ops.length <= 256 && body.ops.every(([at]) => at >= start && at < start+4*256);
}
function hasGaps(body) {
  const pcs = new Set(body.ops.map(([pc]) => pc));
  return Math.max(...pcs) !== body.entry+4*(pcs.size-1);
}

// A hot short function can have several identical copies in a save.
// Pick an anchor by source coverage alone before opening the file. The
// checkpoint reader still requires a unique match and checks every word.
export function checkpointSamples(samples) {
  const bodies = samples.map(({entry,ops}) => ({entry,ops}));
  let best, size = 0;
  for (const b of bodies) {
    const pcs = new Set(b.ops?.map(([pc]) => pc));
    if (pcs.size > size && Array.from({length:8},(_,i) => pcs.has(b.entry+4*i)).every(Boolean)) {
      best = b;
      size = pcs.size;
    }
  }
  check(best,'anchor');
  return [best,...bodies.filter(b => b !== best)];
}

function select(control,probe) {
  const bodies = probe.profile.bodies, samples = control.profile.bodies;
  const weights = new Map(samples.map(({id,ms}) => [id,100*ms/control.guest.thread.all.cpuMs]));
  const digests = new Map();
  for (const b of samples) if (b.digest) {
    const key = prefix(b);
    check(!digests.has(key) || digests.get(key) === b.digest,'module identity');
    digests.set(key,b.digest);
  }
  const {sites:frequent,unbalanced} = returnSites(bodies), stable = frequent.filter(s => s.eligible);
  const pending = new Map(), owners = new Map(), rosters = new Map();
  for (const s of stable) {
    const name = prefix(bodies[s.caller]);
    if (!digests.has(name) || !fits(bodies[s.caller]) || !fits(bodies[s.callee])) continue;
    if (!pending.has(name)) pending.set(name,[]);
    pending.get(name).push(s);
    for (const id of [s.caller,s.callee]) {
      const b = bodies[id];
      owners.set(id,{...b,entry:b.entries[0],wasmBytes:b.bytes});
    }
  }
  for (const b of bodies) {
    const name = prefix(b);
    if (!pending.has(name)) continue;
    if (!rosters.has(name)) rosters.set(name,[]);
    rosters.get(name).push({name:b.name,entries:b.entries,bytes:b.bytes});
  }
  // Keep only source words and minimal metadata across scene boundaries.
  const group = [...owners.values()].filter(hasGaps);
  const {scene,inputs} = control.row;
  const checkpoint = {group,control:{row:{scene,inputs},profile:{bodies:group.length ? checkpointSamples(samples) : []}}};
  const summary = {scene,unbalanced,frequent:returnExposure(frequent,weights),stable:returnExposure(stable,weights),
    retained:returnExposure([...pending.values()].flat(),weights),incomplete:group.length};
  return {summary,checkpoint,pending,owners,rosters,digests,weights,folder:control.folder,lead:samples[0].id};
}

async function rebuild(capture,context,lowering,player,inputs) {
  const {summary,checkpoint,pending,owners,rosters,digests,weights,folder} = capture;
  const {core,source,translate,identity,claimEntries,assembleRegion,assembleSplit,coreAssembleOptions,
    patchRegionHeap,worker,census} = context;
  const {heapBases:[ramBase,l1Base],codegenMask} = identity();
  const {assemble} = coreAssembleOptions(core.module);
  check(assemble.chain && codegenMask === 0x48270000,'settings');
  const recovered = new Map(), {group} = checkpoint;
  if (group.length && inputs) {
    const {ranges,gaps} = await recoverSource(source,inputs,checkpoint);
    summary.recoveredWords = gaps;
    group.forEach((body,i) => recovered.set(body,ranges[i]));
  }
  const build = privateReturnBuilder(worker,census);
  const assembled = [], refused = [], skipped = [];
  let verified = 0;
  const link = (assembleBody,fragments) => {
    const unit = assembleBody(fragments,{...assemble,fragmentEntries:true});
    check(!unit.hintsConflicting && !unit.hintsDropped && WebAssembly.validate(unit.bytes),'assembly');
    return unit;
  };
  for (const [name,sites] of pending) {
    const digest = digests.get(name), roster = rosters.get(name);
    const bytes = Uint8Array.from(readFileSync(join(folder,digest+'.wasm')));
    check(hash(bytes) === digest,'digest');
    const module = readRegion(patchRegionHeap(bytes,{ramBase,l1Base}));
    const fragments = new Map(), claims = new Map();
    for (const id of new Set(sites.flatMap(s => [s.caller,s.callee]))) {
      const body = owners.get(id), {entry} = body;
      if (hasGaps(body) && !recovered.has(body)) continue;
      const words = recovered.get(body) ?? contiguousSource(body);
      const job = await translate(words,{entry});
      check(job.fragment && same(job.fragment.entries,body.entries),'translation');
      verifyPacket(job.packet,body);
      const [claim] = claimEntries([job.fragment]);
      const final = new BatchPipeline(lowering).lower(claim);
      const index = module.inner+2+roster.findIndex(b => b.name === body.name);
      const linked = linkedBytes(module,{...body,index},localCalls(module,roster,body,final));
      await checkEstimateRelocations(linked,() => core.module.HEAPU8,player);
      fragments.set(id,final);
      claims.set(id,claim);
      ++verified;
    }
    for (const s of sites) {
      const pair = [fragments.get(s.caller),fragments.get(s.callee)];
      if (!pair.every(Boolean)) {
        skipped.push(s);
        continue;
      }
      const binding = {original:claims.get(s.caller),lowering};
      const budget = build(pair,s.pc,'budget',binding);
      if (!budget) {
        refused.push(s);
        continue;
      }
      const copy = build(pair,s.pc,'copy',binding);
      check(copy && copy.caller === 0 && budget.caller === 0 &&
        copy.relocated === budget.relocated && same(copy.edits,budget.edits),'caller');
      const before = link(assembleRegion,pair);
      const control = link(assembleSplit,copy.fragments), after = link(assembleSplit,budget.fragments);
      for (const unit of [control,after])
        check(same(before.entries,unit.entries) && same(before.helpers,unit.helpers),'metadata');
      const ordinal = pair[0].entries.indexOf(s.pc);
      verifyReturnGroup(before.bytes,control.bytes,after.bytes,{caller:0,callee:1,ordinal},budget.edits);
      assembled.push({...s,relocated:budget.relocated,copy:control.bytes.length-before.bytes.length,
        protocol:after.bytes.length-control.bytes.length});
    }
  }
  const exposure = rows => returnExposure(rows,weights);
  const costs = rows => ({...exposure(rows),copyBytes:sum(rows,s => s.copy),protocolBytes:sum(rows,s => s.protocol)});
  function policy(rows) {
    const singles = new Map();
    for (const s of rows) if (!singles.has(s.caller)) singles.set(s.caller,s);
    const selected = [...singles.values()];
    const compact = selected.filter(s => s.copy <= 4096);
    return {assembled:exposure(rows),selected:costs(selected),compact:costs(compact),
      otherCallers:costs(compact.filter(s => s.caller !== capture.lead))};
  }
  const recoveredSites = assembled.filter(s => s.relocated);
  return {...summary,verified,missingSource:exposure(skipped),refused:exposure([...refused,...recoveredSites]),
    ...policy(assembled.filter(s => !s.relocated)),relocated:exposure(recoveredSites),
    checked:{...policy(assembled),refused:exposure(refused)}};
}

export async function replayReturns([study,dir,original,multi,inputs,scene],context) {
  const ledger = verifiedStudy(study);
  const player = analysisHeap();
  const batch = readFileSync(directWorkerPath), lowering = new WebAssembly.Module(batch);
  const args = scene === undefined ? [dir,original,multi] : [dir,scene,original,multi];
  const captures = blockReports(args,(control,probe,prior,counters) => {
    const reference = matchReference(ledger,study,control.row.scene,true);
    check(hash(batch) === reference.config.worker,'worker');
    for (const run of [control,probe]) verifyRow(reference,'D',run,control.row.placement.build);
    checkModules(control);
    placementBlocks(control,probe,prior,counters);
    return select(control,probe);
  },true);
  const results = [];
  for (const capture of captures)
    results.push(await rebuild(capture,context,lowering,player,inputs === '-' ? null : inputs));
  return results;
}
