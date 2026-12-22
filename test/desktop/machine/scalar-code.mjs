// SPDX-License-Identifier: GPL-2.0-or-later
// Private eager compilation of the most frequent scalar candidate's owner.
// No guest execution. Never publish addresses, code or per-register data.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {readSelection} from './compare.mjs';
import {readRegion,walkSites} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';

function check(ok) {
  if (!ok) throw Error('Unverified scalar compiler trace');
}

// Compare every lane separately. Equal totals can conceal a missing
// store at one offset and a new store at another. The comparison is
// across a whole function, without reconstructing register provenance.
export function laneCounts(code,imports,hints,entries,text,words) {
  const lanes = new Map();
  for (let offset = 160; offset < 672; offset += 8)
    lanes.set(offset,{wasm:0,allocated:0,target:0});
  for (const word of words) {
    if (word >>> 26 !== 59) continue;
    const offset = 160+16*(word >>> 21 & 31);
    ++lanes.get(offset).target;
    ++lanes.get(offset+8).target;
  }
  walkSites(code,imports,hints,{
    onF64Store(offset) {
      if (lanes.has(offset)) ++lanes.get(offset).wasm;
    }
  });
  const {counts} = allocation(text,entries,offset => ++lanes.get(offset).allocated);
  const stores = {wasm:0,allocated:0,missing:0,extra:0,target:0,targetSameCount:0};
  for (const {wasm,allocated,target} of lanes.values()) {
    check(wasm >= target);
    stores.target += target;
    if (wasm === allocated) stores.targetSameCount += target;
    stores.wasm += wasm;
    stores.allocated += allocated;
    stores.missing += Math.max(0,wasm-allocated);
    stores.extra += Math.max(0,allocated-wasm);
  }
  const {spills,reloads} = counts.stackMoves;
  return {stores,spills,reloads};
}

export async function scalarCode(out,control,{row,span,sites}) {
  const sampled = control.profile.bodies.find(b => b.id === row.id);
  check(sampled && sites?.published === span.math);
  // A lower-ranked owner may be present in a higher-ranked sibling's
  // verified module. Use the group only to locate it, then check its
  // own index, full name and byte count before launching the compiler.
  const group = sampled.name.slice(0,10);
  const anchors = new Set(control.profile.bodies
    .filter(b => b.digest && b.name.startsWith(group)).map(b => b.digest));
  check(anchors.size === 1);
  const body = {...sampled,digest:[...anchors][0]};
  const path = join(control.folder,body.digest+'.wasm');
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === body.digest);
  const module = readRegion(bytes);
  check(module.names.get(body.index) === body.name);
  const {code,hints} = module.bodies.get(body.index);
  check(code.length === body.wasmBytes);
  await machineChrome(path,body.index,out,{noInline:true});
  const {evidence,text} = readSelection({browser:control.row.result.browser},body,out);
  check(evidence.noInline);
  const words = row.words.slice(span.start,span.start+span.length);
  const counts = laneCounts(code,module.imports,hints,new Set(module.entries),text,words);
  check(counts.stores.target === 2*span.math);
  return {instructionBytes:evidence.instructionBytes,...counts};
}
