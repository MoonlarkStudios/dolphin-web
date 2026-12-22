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
import {scalarCoverage} from '../desktop/machine/scalar-coverage.mjs';
import {scalarClassifier,scalarCosts,scalarExposure} from '../desktop/machine/scalar-spans.mjs';
import {readWords} from './direct-oracle.mjs';
import {machineChrome} from './machine-chrome.mjs';
import {analysisHeap,checkEstimateRelocations} from './linked-tables.mjs';
import {linkedBytes} from './paired-replay.mjs';
import {BatchPipeline} from './pipeline.js';
import {matchReference} from './placement-match.mjs';
import {verifiedStudy} from './placement-study.mjs';
import {directWorkerPath} from './routes.mjs';
import {contiguousSource,localCalls} from './replay-source.mjs';
import {scalarBinder,scalarEmitter} from './scalar-prefix.js';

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

function captures([study,dir,original,multi,scene],worker,leadingOnly) {
  const ledger = verifiedStudy(study);
  const player = analysisHeap();
  const batch = readFileSync(directWorkerPath), lowering = new WebAssembly.Module(batch);
  const classify = scalarClassifier(), emit = scalarEmitter(worker);
  const args = scene === undefined ? [dir,original,multi] : [dir,scene,original,multi];
  return blockReports(args,(control,probe,prior,counters) => {
    const key = control.row.scene;
    const reference = matchReference(ledger,study,key,true);
    check(hash(batch) === reference.config.worker,'batch');
    for (const run of [control,probe]) verifyRow(reference,'D',run,control.row.placement.build);
    checkModules(control);
    const {rows} = placementBlocks(control,probe,prior,counters);
    let selection;
    if (leadingOnly) {
      let leading;
      scalarCosts(rows,classify,[],undefined,c => { leading = c; });
      check(leading && !leading.span.start,'selection');
      selection = {candidates:[leading]};
    } else selection = scalarCoverage(rows,classify,emit);
    const {pending,overLimit,unretained} = scalarSelection(control.profile.bodies,selection.candidates);
    // Release the large profile and transfer records before the next scene.
    for (const owner of pending) {
      const group = owner.target.name.slice(0,10);
      owner.roster = probe.profile.bodies.filter(b => b.name.startsWith(group));
    }
    const report = {scene:key,...selection.report,overLimit:scalarExposure(overLimit),
      unretained:scalarExposure(unretained)};
    return {report,pending,lowering,player,folder:control.folder,browser:control.row.result.browser};
  },true);
}

// Translate and check one exact owner once. Each eligible label then
// gets an independent substitution into the same immutable control.
async function rebuild({target,roster},{folder,lowering,player},{core,worker,translate,identity,
    regionHash,claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap}) {
  const words = contiguousSource(target);
  const {entry,digest} = target;
  const job = await translate(words,{entry});
  check(job.fragment && same(job.fragment.entries,target.entries) && job.packet,'translation');
  const seen = [];
  for (let at=8;at < job.packet.length;) {
    const count = job.packet[at+4];
    at += 5;
    for (let i=0;i<count;++i,at+=12) seen.push([job.packet[at],job.packet[at+1]]);
  }
  check(same(seen,target.ops),'analyzer');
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
  function compileEntry({row,span}) {
    const pc = target.entries[row.ordinal];
    check(same(row.words,words.slice((pc-entry)/4,(pc-entry)/4+row.words.length)),'entry words');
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
  return {compileEntry,tables};
}

export async function replayScalar(args,context) {
  const [,,,,scene,out] = args;
  check(/^[A-E]$/.test(scene),'scene');
  const [capture] = captures(args,context.worker,true);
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
  for (const capture of captures(args,context.worker,false)) {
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
