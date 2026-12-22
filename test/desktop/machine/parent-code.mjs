// SPDX-License-Identifier: GPL-2.0-or-later
// Compile the retained public bodies even if a CPU sample missed one.
// Only aggregate counts leave the private directory.
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {checkStudy, readRecord, schedule} from '../../rust-regions/call-study.mjs';
import {machineChrome, targetOf} from '../../rust-regions/machine-chrome.mjs';
import {nativeCounts} from '../../rust-regions/machine-instructions.mjs';
import {nativeCost, orderedMatch} from './weights.mjs';
import {load, paired, readSelection} from './compare.mjs';
import {matchTiming} from './direct-code.mjs';
import {readRegion} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';
import {verifyBrowserBuild} from './record.mjs';

const arms = {parentTriple:'T',parentInline:'L',parentLive:'M'};
const frameArms = {parentTriple:'T',parentInline:'L',parentFrame:'R'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = (folder,name) => readFileSync(join(folder,name));

function compareTiming({source},manifest,folder,id) {
  verifyBrowserBuild(source);
  if (source.recipe !== manifest.recipe || source.inputs !== manifest.inputs ||
      source.cpus !== manifest.cpus || !same(source.siblings,manifest.siblings))
    throw Error('Mismatched parent capture');
  const trials = schedule(manifest.cpus,manifest.plan,manifest.scene);
  const matching = [...trials.entries()].filter(([,t]) => t.id === id);
  if (matching.length !== 2) throw Error('Expected two matching parent trials');
  for (const [i,t] of matching) {
    const timed = readRecord(manifest,t,i,read(folder,t.file));
    matchTiming(source.result,timed,id !== 'T');
    const a = source.result.preparation.prepared, b = timed.preparation.prepared;
    if (!same(a.call,b.call) || !same(a.blockInputs,b.blockInputs))
      throw Error('Changed parent inventory');
  }
}

// A missing sample leaves its CPU unknown. Require each retained body to
// identify the exact public function installed for its original source.
export function parentRows(owners, retained, rows, id) {
  const edit = {L:0,M:1,T:-1,R:0}[id];
  if (!['L','M','T','R'].includes(id) || retained?.length !== 3 || owners.length !== 3 ||
      new Set(retained.map(r => r.digest)).size !== (id === 'M' ? 2 : 1) ||
      retained[1].digest !== retained[2].digest ||
      rows.some(r => r.body.direct && r.body.entry !== owners[edit]?.entry))
    throw Error('Invalid parent grouping');
  return owners.map(({entry,entries,lengths,digest},i) => {
    const body = retained[i];
    const found = rows.filter(r => r.body.entries.some(pc => entries.includes(pc)));
    if (entry !== body.entry || !same(entries,body.entries) ||
        !Array.isArray(body.ops) || hash(JSON.stringify(body.ops)) !== digest ||
        lengths.reduce((n,k) => n+k,0) !== body.ops.length ||
        !/^[0-9a-f]{64}$/.test(body.digest) ||
        body.direct !== (edit === i ? true : undefined) || found.length > 1)
      throw Error('Unverified parent function');
    const sample = found[0]?.body;
    if (sample && ['name','index','entry','entries','ops','wasmBytes','direct',
      'privateIndex','privateBytes','privateOwner'].some(k => !same(body[k],sample[k])) ||
        sample?.digest !== undefined && body.digest !== sample.digest)
      throw Error('Different sampled owner');
    return {body,named:found[0]?.browser ?? null};
  });
}

async function compile(pair,{body,named},out,noInline) {
  const path = join(pair.folder,body.digest+'.wasm');
  const bytes = readFileSync(path);
  const t = targetOf(bytes,body.index);
  if (hash(bytes) !== body.digest || t.name !== body.name || t.bodyBytes !== body.wasmBytes)
    throw Error('Invalid retained body');
  const module = readRegion(bytes);
  if (!body.entries.every(entry => module.entries.includes(entry)))
    throw Error('Missing public entry');
  await machineChrome(path,body.index,out,{noInline});
  const {evidence,text} = readSelection(pair,body,out);
  if (evidence.noInline !== noInline) throw Error('Unexpected inlining setting');
  const {counts} = allocation(text,new Set(module.entries));
  return {named,wasm:body.wasmBytes,optimized:evidence.instructionBytes,...counts};
}

// JIT64 can join several browser blocks or omit cold ones. Only count
// a unique, complete match. Keep missing and extra blocks explicit.
export function nativeCoverage(owner,body,blocks,perTick) {
  const joined = blocks.filter(b => orderedMatch({...body,entries:[owner.entry]},b));
  const matches = new Set(), matchedIndices = [];
  if (joined.length === 1) matches.add(joined[0]);
  else {
    let start = 0;
    for (const [i,entry] of owner.entries.entries()) {
      const ops = body.ops.slice(start,start+owner.lengths[i]);
      start += ops.length;
      const found = blocks.filter(b => orderedMatch({entry,entries:[entry],ops},b));
      if (found.length === 1) {
        matches.add(found[0]);
        matchedIndices.push(i);
      }
    }
  }
  const words = new Map(body.ops);
  const summary = {entries:owner.entries.length,matched:matches.size,matchedIndices,
    joined:joined.length===1,extra:blocks.filter(b => !matches.has(b) &&
      b.ops.some(([pc,w]) => words.get(pc) === w)).length,
    named:matches.size ? nativeCost(matches,perTick) : null};
  for (const b of matches) {
    const metrics = {...nativeCounts(b.near.bytes),farBytes:b.far.bytes.length/2,ops:b.ops.length};
    for (const [k,n] of Object.entries(metrics)) summary[k] = (summary[k] ?? 0)+n;
  }
  return summary;
}

async function main([native,dir,timing,out,option]) {
  if (!out || (option !== undefined && option !== '--no-inline') || process.argv.length > 7)
    throw Error('Expected parent replay inputs');
  checkStudy(timing);
  const manifest = JSON.parse(read(timing,'suite.json'));
  const frame = ['frame','frameRepeat'].includes(manifest.plan);
  if ((!frame && !['parent','parentRepeat'].includes(manifest.plan)) || manifest.scene !== 'E')
    throw Error('Expected scene E parent study');
  const {owners,edges:[edge]} = JSON.parse(read(timing,'recipe.json'));
  const noInline = option === '--no-inline';
  const result = {noInline};
  mkdirSync(out,{mode:0o700});
  for (const [host,id] of Object.entries(frame ? frameArms : arms)) {
    const pair = paired(native,dir,'E',host);
    compareTiming(pair,manifest,timing,id);
    const {parentOwners} = load(dir,host,'E').profile;
    const rows = parentRows(owners,parentOwners,pair.rows,id);
    if (id === 'T') {
      const {blocks} = load(native,'native','E').profile;
      result.native = owners.map((owner,i) => nativeCoverage(owner,rows[i].body,blocks,pair.perTick));
      result.selectedNativeMatch = result.native[0].joined || result.native[0].matchedIndices.includes(edge.block);
    }
    const {cpuProfile,cpuMs} = pair.source.result.guest.thread.all;
    const cpu = cpuProfile.estimatedMs;
    const arm = {thread:pair.total,chain:cpu.chain*pair.total/cpuMs,control:cpu.regionControl*pair.total/cpuMs};
    for (const [i,name] of ['parent','caller','leaf'].entries())
      arm[name] = await compile(pair,rows[i],join(out,id+'-'+name),noInline);
    result[id] = arm;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch {
    console.error('Private parent replay failed. Expected NATIVE PROFILES STUDY NEW_OUT [--no-inline]');
    process.exitCode = 1;
  }
}
