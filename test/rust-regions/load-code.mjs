// SPDX-License-Identifier: GPL-2.0-or-later
// Compile only. Keep browser-link images and instruction traces private.
import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {readSelection} from '../desktop/machine/compare.mjs';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {allocation} from '../desktop/machine/fallback-counts.mjs';
import {browserGatherImage} from './gather-store.mjs';
import {machineChrome} from './machine-chrome.mjs';

const check = (ok,stage) => { if (!ok) throw Error('Load replay failed at '+stage); };

export async function inspectLoadCode(out,{core,regionHeapOfBytes,patchRegionHeap},
    {control,group,targets},images,assembleBytes,original) {
  const heap = regionHeapOfBytes(original);
  const {entries,inner,names} = readRegion(original);
  const selected = targets.map(({owner}) => {
    const index = group.findIndex(b => b.entries[0] === owner);
    const body = control.profile.bodies.find(b => b.entry === owner);
    check(index >= 0 && body?.index === inner+2+index && body.name === names.get(body.index),
      'load code owner');
    return body.index;
  });
  const roster = [...selected,inner,...group.map((_,i) => inner+2+i).filter(i => !selected.includes(i))];
  check(heap && new Set(roster).size === group.length+1 && images.size === 3,'load code roster');
  const browser = control.row.result.browser;
  mkdirSync(out,{mode:0o700});
  const baseline = new Map(), results = [];
  let common;
  for (const mode of ['neither','padded','both']) {
    const fragments = images.get(mode);
    const plain = patchRegionHeap(assembleBytes(fragments),heap);
    if (mode === 'neither') check(Buffer.from(plain).equals(original),'load code base');
    const {bodies} = readRegion(plain);
    const {bytes:raw,receipt} = await browserGatherImage(core.module,assembleBytes,fragments);
    const bytes = patchRegionHeap(raw,heap);
    const {bytes:size,...binding} = receipt;
    common ??= binding;
    check(same(common,binding) && binding.link === 1 && binding.mode === 'timing' &&
      binding.modules === 1 && binding.helpers === 3 && size === bytes.length &&
      size === plain.length+binding.added,'load code helpers');
    const input = join(out,mode+'.wasm');
    writeFileSync(input,bytes,{flag:'wx',mode:0o600});
    const digest = createHash('sha256').update(bytes).digest('hex');
    const rows = [];
    for (const [i,index] of roster.entries()) {
      const dir = join(out,mode+'-'+i);
      const body = {index,name:names.get(index),digest,wasmBytes:bodies.get(index).code.length};
      await machineChrome(input,index,dir,{traceInlining:true});
      const {evidence,text} = readSelection({browser},body,dir);
      check(!evidence.noInline && evidence.nodes > 0,'load code trace');
      if (mode === 'neither') baseline.set(index,evidence.inlining);
      const {chrome,control,calls,stateLike,frame,stackMoves} = allocation(text,new Set(entries)).counts;
      rows.push({wasm:body.wasmBytes,optimized:evidence.instructionBytes,nodes:evidence.nodes,
        inlined:evidence.inlining.length,sameInlining:same(baseline.get(index),evidence.inlining),
        blocks:chrome.blocks,branches:control.conditional,calls,stateLike,slots:frame.referencedSlots,
        spills:stackMoves.spills,reloads:stackMoves.reloads});
    }
    results.push({mode,size,rows});
  }
  check(results[1].size === results[2].size,'load code size');
  return {scene:'D',browser,sites:common.sites,added:common.added,results};
}
