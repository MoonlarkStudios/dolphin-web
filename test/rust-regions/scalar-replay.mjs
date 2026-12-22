// SPDX-License-Identifier: GPL-2.0-or-later
// Recreate a retained owner under the original build and batch recipe.
// Compile only. Never install a captured guest program or print its words.
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {checkModules,readSelection} from '../desktop/machine/compare.mjs';
import {allocation} from '../desktop/machine/fallback-counts.mjs';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {blockReports,placementBlocks} from '../desktop/machine/placement-blocks.mjs';
import {verifyRow} from '../desktop/machine/placement-replay.mjs';
import {runExposure,scalarCoverage,scalarRunCoverage} from '../desktop/machine/scalar-coverage.mjs';
import {scalarClassifier,scalarCosts,scalarExposure} from '../desktop/machine/scalar-spans.mjs';
import {readWords} from './direct-oracle.mjs';
import {machineChrome} from './machine-chrome.mjs';
import {analysisHeap,checkEstimateRelocations} from './linked-tables.mjs';
import {linkedBytes} from './paired-replay.mjs';
import {BatchPipeline} from './pipeline.js';
import {matchReference} from './placement-match.mjs';
import {verifiedStudy} from './placement-study.mjs';
import {directWorkerPath} from './routes.mjs';
import {contiguousSource,localCalls,verifyPacket} from './replay-source.mjs';
import {scalarBinder,scalarEmitter,scalarRunBinder,scalarRunEmitter} from './scalar-prefix.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function check(ok,phase) {
  if (!ok) throw Error('Scalar replay failed at '+phase);
}

// Both arms use the same single-owner assembly. Disable inlining and
// distinguish scheduled moves from executed spill traffic.
async function inspect(out,arm,browser,bytes) {
  const m = readRegion(bytes), index = m.inner+2;
  check(m.bodies.size === 4 && m.bodies.has(index),'isolated owner');
  const body = {index,digest:hash(bytes),name:m.names.get(index),wasmBytes:m.bodies.get(index).code.length};
  const path = join(out,arm+'.wasm'), trace = join(out,arm);
  writeFileSync(path,bytes,{flag:'wx',mode:0o600});
  await machineChrome(path,index,trace,{noInline:true});
  const {evidence,text} = readSelection({browser},body,trace);
  check(evidence.noInline,'inlining');
  const {counts} = allocation(text,new Set(m.entries));
  const {spills,reloads} = counts.stackMoves;
  const {fprReads,fprWrites} = counts.stateLike;
  return {instructionBytes:evidence.instructionBytes,blocks:counts.chrome.blocks,spills,reloads,fprReads,fprWrites};
}

// Select only owners with a retained module. A sampled sibling can
// identify a module, but only an exact linked-body match admits a replay.
export function scalarSelection(bodies,candidates) {
  const pending = new Map(), overLimit = [], unretained = [];
  for (const item of candidates) {
    const {id,ordinal} = item.row;
    const body = bodies.find(b => b.id === id);
    check(body?.entries.length > 1 && Number.isInteger(ordinal) && ordinal >= 0 && ordinal < body.entries.length,'owner');
    if (body.ops.length > 256) {
      overLimit.push(item);
      continue;
    }
    const group = body.name.slice(0,10);
    const digests = new Set(bodies.filter(b => b.digest && b.name.startsWith(group)).map(b => b.digest));
    check(digests.size <= 1,'module identity');
    if (!digests.size) {
      unretained.push(item);
      continue;
    }
    if (!pending.has(id)) pending.set(id,{target:{...body,digest:[...digests][0]},items:[]});
    pending.get(id).items.push(item);
  }
  return {pending:[...pending.values()],overLimit,unretained};
}

function captures([study,dir,original,multi,scene],worker,mode) {
  const ledger = verifiedStudy(study);
  const player = analysisHeap();
  const batch = readFileSync(directWorkerPath), lowering = new WebAssembly.Module(batch);
  const classify = scalarClassifier(), runs = mode === 'runs';
  const emit = runs ? scalarRunEmitter(worker) : scalarEmitter(worker);
  const args = scene === undefined ? [dir,original,multi] : [dir,scene,original,multi];
  return blockReports(args,(control,probe,prior,counters) => {
    const key = control.row.scene;
    const reference = matchReference(ledger,study,key,true);
    check(hash(batch) === reference.config.worker,'batch');
    for (const run of [control,probe]) verifyRow(reference,'D',run,control.row.placement.build);
    checkModules(control);
    const {rows} = placementBlocks(control,probe,prior,counters);
    let selection;
    if (mode === 'leading') {
      let leading;
      scalarCosts(rows,classify,[],undefined,c => { leading = c; });
      check(leading && !leading.span.start,'selection');
      selection = {candidates:[leading]};
    } else selection = (runs ? scalarRunCoverage : scalarCoverage)(rows,classify,emit);
    const {pending,overLimit,unretained} = scalarSelection(control.profile.bodies,selection.candidates);
    // Release the large profile and transfer records before the next scene.
    for (const owner of pending) {
      const group = owner.target.name.slice(0,10);
      owner.roster = probe.profile.bodies.filter(b => b.name.startsWith(group));
      owner.lengths = probe.profile.bodies[owner.target.id].lengths;
    }
    const report = {scene:key,...selection.report};
    const capture = {report,pending,lowering,player,folder:control.folder,browser:control.row.result.browser};
    if (runs) return {...capture,overLimit,unretained,selection};
    report.overLimit = scalarExposure(overLimit);
    report.unretained = scalarExposure(unretained);
    return capture;
  },true);
}

// Translate and check one exact owner once. Each eligible label then
// gets an independent substitution into the same immutable control.
async function rebuild({target,roster,lengths},{folder,lowering,player},{core,worker,translate,identity,
    regionHash,claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap}) {
  const words = contiguousSource(target);
  const {entry,digest} = target;
  const job = await translate(words,{entry});
  check(job.fragment && same(job.fragment.entries,target.entries) && job.packet,'translation');
  verifyPacket(job.packet,{...target,lengths});
  const host = {identity,regionHash,readWords:(at,n) => readWords(core,at,n)};
  const [owner] = claimEntries([job.fragment]);
  const final = new BatchPipeline(lowering).lower(owner);
  const bytes = Uint8Array.from(readFileSync(join(folder,digest+'.wasm')));
  check(hash(bytes) === digest,'digest');
  const {heapBases:[ramBase,l1Base]} = identity();
  const module = readRegion(patchRegionHeap(bytes,{ramBase,l1Base}));
  const linked = linkedBytes(module,target,localCalls(module,roster,target,final));
  const tables = await checkEstimateRelocations(linked,() => core.module.HEAPU8,player);
  const {assemble} = coreAssembleOptions(core.module);
  const assembleOne = f => {
    const unit = assembleRegion([f],{...assemble,fragmentEntries:true});
    check(!unit.hintsDropped && !unit.hintsConflicting && WebAssembly.validate(unit.bytes),'assembly');
    return unit;
  };
  const before = assembleOne(final);
  function entryOf(row) {
    const pc = target.entries[row.ordinal];
    check(same(row.words,words.slice((pc-entry)/4,(pc-entry)/4+row.words.length)),'entry words');
    return pc;
  }
  function compileRun({row,span}) {
    const pc = entryOf(row);
    const bind = scalarRunBinder(worker,host,pc,lowering,span.start,span.length);
    const compile = bind(job,words);
    if (!compile) return {refusal:'capture'};
    const original = compile(owner);
    if (!original) return {refusal:'original'};
    const direct = compile(owner,final);
    if (!direct) return {refusal:'batch'};
    const {fragment,start,hot,fallback,resume} = direct;
    check(start < hot && hot < fallback && fallback < resume && resume <= fragment.code.length,'run bounds');
    check(hot-start === original.hot-original.start &&
      same(fragment.code.slice(start,fallback),original.fragment.code.slice(original.start,original.fallback)),
      'direct run parity');
    const after = assembleOne(fragment);
    check(same(before.entries,after.entries),'run ownership');
    return {before,after,metrics:{control:final.code.length,candidate:fragment.code.length,
      moduleGrowth:after.bytes.length-before.bytes.length}};
  }
  function compileEntry({row,span}) {
    const pc = entryOf(row);
    const compile = scalarBinder(worker,host,pc,lowering)(job,words);
    check(compile,'capture');
    const raw = compile(owner);
    if (!raw) return {refusal:'original'};
    const direct = compile(owner,final);
    if (!direct) return {refusal:'batch'};
    const combined = scalarBinder(worker,host,pc,lowering,true)(job,words)?.(owner,final);
    check(combined && same(combined.fragment.code.slice(combined.fallback),
      direct.fragment.code.slice(direct.fallback)),'fallback parity');
    check(same(raw.fragment.code.slice(raw.start,raw.fallback),
      direct.fragment.code.slice(direct.start,direct.fallback)),'prefix parity');
    const after = assembleOne(direct.fragment), grouped = assembleOne(combined.fragment);
    check(same(before.entries,after.entries) && same(before.entries,grouped.entries),'ownership');
    const metrics = {entries:target.entries.length,ordinal:row.ordinal,operations:span.length,math:span.math,
      overwritten:span.overwrittenMath,control:final.code.length,candidate:direct.fragment.code.length,
      originalLaneWrites:2*span.length,directLaneWrites:2*span.outputs,
      prefix:direct.fallback-direct.start,original:direct.resume-direct.fallback-1,
      moduleGrowth:after.bytes.length-before.bytes.length,combinedPrefix:combined.fallback-combined.start,
      combinedModuleGrowth:grouped.bytes.length-before.bytes.length};
    return {metrics,before,after,grouped};
  }
  return {compileEntry,compileRun,tables};
}

export async function replayScalar(args,context) {
  const [,,,,scene,out] = args;
  check(/^[A-E]$/.test(scene),'scene');
  const [capture] = captures(args,context.worker,'leading');
  const [owner] = capture.pending;
  check(owner,'retained owner');
  const {compileEntry} = await rebuild(owner,capture,context);
  const {metrics,before,after,grouped,refusal} = compileEntry(owner.items[0]);
  check(!refusal,'selected prefix');
  const result = {scene,...metrics};
  if (out) {
    mkdirSync(out,{mode:0o700});
    const {browser} = capture;
    result.before = await inspect(out,'control',browser,before.bytes);
    result.after = await inspect(out,'candidate',browser,after.bytes);
    result.combined = await inspect(out,'combined',browser,grouped.bytes);
  }
  return result;
}

export async function replayScalarCoverage(args,context) {
  const results = [];
  for (const capture of captures(args,context.worker,'coverage')) {
    const {report,pending} = capture;
    const original = [], batch = [], assembled = [], sizes = [];
    const verifiedTableSites = {fres:0,frsqrte:0};
    for (const owner of pending) {
      const {compileEntry,tables} = await rebuild(owner,capture,context);
      verifiedTableSites.fres += tables.fres;
      verifiedTableSites.frsqrte += tables.frsqrte;
      for (const item of owner.items) {
        const {refusal,metrics} = compileEntry(item);
        if (refusal === 'original') original.push(item);
        else if (refusal === 'batch') batch.push(item);
        else {
          assembled.push(item);
          sizes.push(metrics);
        }
      }
    }
    const range = key => {
      const values = sizes.map(m => m[key]);
      return values.length ? [Math.min(...values),Math.max(...values)] : null;
    };
    results.push({...report,verifiedTableSites,originalRefused:scalarExposure(original),batchRefused:scalarExposure(batch),
      assembled:scalarExposure(assembled),moduleGrowth:range('moduleGrowth'),
      combinedModuleGrowth:range('combinedModuleGrowth')});
  }
  return results;
}

// A claimed owner can omit unvisited addresses or extend backwards.
// Exclude these owners from replay. The source reader
// still checks alignment, repeated words and MEM1 bounds independently.
export function completeScalarSource({entry,ops}) {
  const pcs = new Set(ops.map(([pc]) => pc));
  return pcs.size > 0 && Array.from({length:pcs.size},(_,i) => entry+4*i).every(pc => pcs.has(pc));
}

function describeRun(item) {
  if (!item) return null;
  const {row:{percent,visits},span,modes,metrics} = item;
  const {length,math,loads,inputs,outputs,fused,overwrittenMath,forwarded} = span;
  return {modes,interior:span.start > 0,percent,visits,length,math,loads,inputs,outputs,fused,
    overwrittenMath,forwarded,...metrics};
}

// Rank by projected superseded arithmetic results, then arithmetic volume.
// Never multiply the enclosing function's sampled CPU by those counts.
function stronger(a,b) {
  return !b || (a.span.overwrittenMath*a.row.visits-b.span.overwrittenMath*b.row.visits ||
    a.span.math*a.row.visits-b.span.math*b.row.visits) > 0;
}

export function runSummary(groups,mode) {
  const fields = {};
  for (const [key,items] of Object.entries(groups))
    fields[key] = runExposure(items.filter(x => x.modes.includes(mode)));
  const {candidates,overLimit,unretained,incomplete,capture,original,batch,assembled} = fields;
  check([overLimit,unretained,incomplete,capture,original,batch,assembled].reduce((n,x) => n+x.spans,0) ===
    candidates.spans,'run accounting');
  const accepted = groups.assembled.filter(x => x.modes.includes(mode));
  const leading = items => describeRun(items.reduce((best,x) => stronger(x,best) ? x : best,null));
  const fused = accepted.filter(x => x.span.fused);
  const growth = accepted.map(x => x.metrics.moduleGrowth);
  return {...fields,interior:runExposure(accepted.filter(x => x.span.start > 0)),
    fourOrMore:runExposure(accepted.filter(x => x.span.math >= 4)),withFused:runExposure(fused),
    moduleGrowth:growth.length ? [Math.min(...growth),Math.max(...growth)] : null,
    leading:leading(accepted),leadingFused:leading(fused)};
}

// Each candidate changes exactly one span in an otherwise identical
// five-pass owner. The two screens can overlap and must never be summed.
// Trace the leading assembled run in the selected scene. Use B by
// default because it had the largest projected volume of overwrites.
export async function replayScalarRuns(args,context) {
  const results = [];
  const trace = context.output && (args[4] ?? 'B');
  check([4,5].includes(args.length),'run arguments');
  for (const capture of captures(args,context.worker,'runs')) {
    const {report,pending,selection,overLimit,unretained} = capture;
    const groups = {candidates:selection.candidates,emitterRefused:selection.refused,overLimit,
      unretained,incomplete:[],capture:[],original:[],batch:[],assembled:[]};
    const verifiedTableSites = {fres:0,frsqrte:0};
    let leading;
    for (const owner of pending) {
      if (!completeScalarSource(owner.target)) {
        groups.incomplete.push(...owner.items);
        continue;
      }
      const {compileRun,tables} = await rebuild(owner,capture,context);
      verifiedTableSites.fres += tables.fres;
      verifiedTableSites.frsqrte += tables.frsqrte;
      for (const item of owner.items) {
        const {refusal,before,after,metrics} = compileRun(item);
        if (refusal) groups[refusal].push(item);
        else {
          const result = {...item,metrics};
          groups.assembled.push(result);
          if (report.scene === trace && stronger(result,leading?.item))
            leading = {item:result,before:before.bytes,after:after.bytes};
        }
      }
    }
    const result = {...report,verifiedTableSites,runs:runSummary(groups,'runs'),
      arithmetic:runSummary(groups,'arithmetic')};
    if (report.scene === trace) {
      check(leading,'assembled trace');
      const {output} = context;
      mkdirSync(output,{mode:0o700});
      result.trace = {selection:describeRun(leading.item),
        before:await inspect(output,'control',capture.browser,leading.before),
        after:await inspect(output,'candidate',capture.browser,leading.after)};
    }
    results.push(result);
  }
  return results;
}
