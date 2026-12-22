// SPDX-License-Identifier: GPL-2.0-or-later
// Offline only. Recreate the selected public owner after batch lowering.
// Never install the reconstructed code or execute any captured program.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {readWords} from './direct-oracle.mjs';
import {fragmentBinder} from './expressions.js';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {gatherAssembler} from './gather-store.mjs';
import {directBody,pairedBinder} from './paired-body.js';
import {selectPublicPair} from './public-pair-selection.mjs';
import {placedSnapshot} from './placement-proof.js';
import {bindPublicPair,markerGrowth} from './public-pair.js';
import {BatchPipeline} from './pipeline.js';
import {placementReference} from './placement-study.mjs';
import {directWorkerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function check(ok,where) {
  if (!ok) throw Error('Paired replay failed at '+where);
}

// Relocate the unlinked control to the *existing* helper and inner
// indices. Some other owners have incomplete source. Never fabricate
// replacements for them to claim a complete module reconstruction.
export function checkLinkedBody(module,target,fragment) {
  const {code,retained} = linkedBytes(module,target,fragment);
  check(same(code,retained),'retained body');
}

// Reproduce import indices and require identical metadata and branch
// hints. Callers must still compare the two resulting instruction streams.
export function linkedBytes(module,target,fragment) {
  const retained = module.bodies.get(target.index);
  check(retained && module.names.get(target.index) === target.name &&
    same(target.entries,fragment.entries) && target.wasmBytes === fragment.code.length,'owner');
  const code = Uint8Array.from(fragment.code), hints = new Map();
  let dispatch = 0;
  for (const {kind,name,offset,likely} of fragment.relocs) {
    if (kind === 'heap') continue; // Already rebased by patchRegionHeap.
    if (kind === 'hint') {
      check(!hints.has(offset),'duplicate hint');
      hints.set(offset,likely);
      continue;
    }
    const inner = kind === 'dispatch';
    if (inner) ++dispatch;
    const index = inner ? module.inner : module.imports.indexOf(name);
    check((inner || kind === 'import') && index >= 0 && index < 128 &&
      code[offset-1] === (inner ? 18 : 16) &&
      [128,128,128,128,0].every((b,i) => code[offset+i] === b),'relocation');
    code[offset] |= index;
  }
  check(dispatch === 1 && same(hints,retained.hints),'hints');
  return {code,retained:retained.code};
}

export async function replayPaired([study,dir,scene],{core,api,translate,identity,regionHash,
    census,paired,lab,claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap}) {
  check(scene === undefined || /^[A-E]$/.test(scene),'scene');
  const worker = readFileSync(directWorkerPath);
  const lower = new WebAssembly.Module(worker);
  const bind = pairedBinder(census,paired), mounted = pairedBinder(lab,lab);
  const {assemble} = coreAssembleOptions(core.module);
  const {heapBases:[ramBase,l1Base],codegenMask} = identity();
  check(assemble.chain && codegenMask === 0x48270000,'settings');
  const host = {identity,regionHash,source:true,readWords:(pc,n) => readWords(core,pc,n)};
  const capture = fragmentBinder(host,(fragment,packet,words,args,lowered) =>
    ({fragment,packet,words,...lowered()}));
  const rows = [];
  let stamp;
  for (const key of scene ?? 'ABCDE') {
    const ref = placementReference(study,key,true);
    check(hash(worker) === ref.config.worker,'batch worker');
    const selection = selectPublicPair(dir,key,ref,stamp);
    const {control,target,recipe,words} = selection;
    stamp = selection.stamp;
    const {entry,digest} = target;
    const job = await translate(words,{entry});
    const sessions = ['control','timing','hits'].map(mode => {
      const live = bindPublicPair(core.module,api,lab,{mode,recipe},mode === 'hits' ? instrumentSites : undefined);
      live.capture(core.module,job,job);
      return {mode,live};
    });
    const resolve = capture(job,words);
    check(resolve,'capture');
    const [claimed] = claimEntries([job.fragment]);
    const final = new BatchPipeline(lower).lower(claimed);
    const data = resolve(claimed,final);
    check(data?.current(),'binding');
    const bytes = Uint8Array.from(readFileSync(join(control.folder,digest+'.wasm')));
    check(hash(bytes) === digest,'digest');
    const module = readRegion(patchRegionHeap(bytes,{ramBase,l1Base}));
    checkLinkedBody(module,target,final);
    const direct = directBody(bind,data,words.length);
    const player = directBody(mounted,data,words.length);
    check(same(direct,player) && data.current(),'adapter parity');
    let markers,hintBytes,timingSize;
    for (const {mode,live} of sessions) {
      const [f] = live.lower([claimed],[final]);
      const proof = await live.report();
      check(proof.mode === mode && proof.source === recipe.source &&
        proof.input === hash(placedSnapshot(final)) && proof.output === hash(placedSnapshot(direct.fragment)) &&
        proof.before === final.code.length && proof.after === direct.fragment.code.length,'live receipt');
      if (mode === 'hits') {
        markers = proof.marked;
        check(markers >= 52 && markers <= 84 && f.code.length === proof.after+markers &&
          same(live.snapshot(),[0,0,0,0]),'instrumentation');
      } else check(!proof.marked && (mode === 'control' ? f === final : same(f,direct.fragment)),'installed arm');
      const unit = assembleRegion([f],{...assemble,fragmentEntries:true});
      if (mode === 'timing') timingSize = unit.bytes.length;
      if (mode === 'hits') {
        hintBytes = proof.hintBytes;
        check(markerGrowth(proof,unit.bytes.length-timingSize),'marker framing');
      }
      check(!unit.hintsConflicting && !unit.hintsDropped && WebAssembly.validate(unit.bytes) &&
        same(unit.entries,[[entry,0]]),'standalone assembly');
      for (const fifo of ['control','timing']) {
        const assembler = await gatherAssembler(core.module,fifo);
        const linked = assembler.assembleRegion([f],{...assemble,fragmentEntries:true});
        check(!linked.hintsConflicting && !linked.hintsDropped && WebAssembly.validate(linked.bytes) &&
          same(unit.entries,linked.entries) && (fifo !== 'control' || same(unit.bytes,linked.bytes)),'fifo assembly');
      }
    }
    const extraImports = new Set(direct.fragment.relocs.filter(r =>
      r.kind === 'import' && !module.imports.includes(r.name)).map(r => r.name));
    rows.push({scene:key,rank:control.profile.bodies.indexOf(target)+1,
      members:module.bodies.size-3,controlBytes:final.code.length,
      directBytes:direct.fragment.code.length,addedCallSites:direct.links-1,extraImports:extraImports.size,markers,hintBytes});
  }
  return rows;
}
