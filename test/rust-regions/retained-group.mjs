// SPDX-License-Identifier: GPL-2.0-or-later
// Rebuild the complete scene D module with the recorded placement,
// including unsampled neighbors. No execution or installation.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {recoverSource} from '../desktop/machine/checkpoint-source.mjs';
import {loadSelection} from '../desktop/machine/load-selection.mjs';
import {BatchPipeline} from './pipeline.js';
import {placementReference} from './placement-study.mjs';
import {verifyPacket} from './replay-source.mjs';
import {directWorkerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok,where) => { if (!ok) throw Error('Group replay failed at '+where); };

export function retainedGroup([study,dir,original,multi,inputs]) {
  const reference = placementReference(study,'D',true);
  const worker = readFileSync(directWorkerPath);
  check(hash(worker) === reference.config.worker,'worker');
  const selection = loadSelection([dir,original,multi],reference);
  return {selection,worker,inputs};
}

export async function rebuildGroup({selection,worker,inputs},{source,core,translate,identity,
    claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap},capture) {
  const {group,targets,control} = selection;
  const {matched,gaps,ranges} = await recoverSource(source,inputs,selection);
  const {assemble} = coreAssembleOptions(core.module);
  const {heapBases:[ramBase,l1Base],codegenMask} = identity();
  check(assemble.chain && codegenMask === 0x48270000,'settings');
  const raw = [];
  for (const [i,owner] of group.entries()) {
    const entry = owner.entries[0];
    const job = await translate(ranges[i],{entry});
    check(job.fragment && same(job.fragment.entries,owner.entries),'translation');
    verifyPacket(job.packet,owner);
    capture?.(job,owner,ranges[i]);
    raw.push(job.fragment);
  }
  const claims = claimEntries(raw);
  check(claims.length === group.length && claims.every((c,i) => same(c.entries,group[i].entries)),'claims');
  const pipeline = new BatchPipeline(new WebAssembly.Module(worker));
  const lowered = claims.map(f => pipeline.lower(f));
  check(lowered.every((f,i) => f.code.length === group[i].bytes),'lowering');
  const roster = group.flatMap((b,i) => b.entries.map(pc => [pc,i])).sort(([a],[b]) => a-b);
  function assembleBytes(fragments,link = assembleRegion) {
    const result = link(fragments,{...assemble,fragmentEntries:true});
    check(!result.hintsConflicting && !result.hintsDropped && WebAssembly.validate(result.bytes) &&
      same(result.entries,roster),'assembly');
    return result.bytes;
  }
  const bytes = assembleBytes(lowered);
  const digest = control.profile.bodies.find(b => b.entry === targets[0].owner)?.digest;
  check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),'sample');
  const retained = readFileSync(join(control.folder,digest+'.wasm'));
  check(hash(retained) === digest &&
    same(bytes,patchRegionHeap(Uint8Array.from(retained),{ramBase,l1Base})),'original module');
  return {matched,gaps,claims,lowered,bytes,retained,assembleBytes,entries:roster.length};
}
