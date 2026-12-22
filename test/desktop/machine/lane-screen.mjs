// SPDX-License-Identifier: GPL-2.0-or-later
// Offline screen of sampled owners in the weighted five-pass capture.
// A static pair neither establishes a fast-arm hit nor isolates its CPU.
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readRegion,replaceRegionBody,walkSites} from './fallback-census.mjs';
import {blockReports,placementBlocks} from './placement-blocks.mjs';

function check(ok) {
  if (!ok) throw Error('Invalid lane screen evidence');
}

const locals = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123];

// The pinned emitter uses state pointer 0, an f64 local and a two-byte
// offset. Require consecutive PS0 and PS1 slots of the same register.
function pair(code,at) {
  const source = code[at+3];
  if (source !== 6 && !(source >= 40 && source <= 55)) return;
  const lo = (code[at+6] & 127) + 128*code[at+7];
  if (lo < 160 || lo >= 672 || lo%16) return;
  function store(i,offset) {
    return code[i] === 32 && code[i+1] === 0 && code[i+2] === 32 && code[i+3] === source &&
      code[i+4] === 57 && code[i+5] === 3 && code[i+6] === (128 | (offset & 127)) &&
      code[i+7] === offset >>> 7;
  }
  if (store(at,lo) && store(at+8,lo+8)) return source;
}

// Decode all arms, including nested fast paths. Only the installed
// instructions are available here. The worker must separately validate
// the pre-link dispatch frame, relocations and edit budget.
export function laneSites({code,hints},imports) {
  check(locals.every((v,i) => code[i] === v) && [2,3].includes(code[17]) && code[18] === 127);
  let scratch = 0, scalar = 0, changedPointer = false;
  const {blocks} = walkSites(code,imports,hints,{
    onInstruction(active,at,op,arg) {
      if ((op === 33 || op === 34) && arg === 0) changedPointer = true;
      if (!active || op !== 32 || arg !== 0) return;
      const source = pair(code,at);
      if (source === 6) ++scratch;
      else if (source !== undefined) ++scalar;
    }
  });
  check(blocks.length > 0 && blocks.length <= 64);
  return changedPointer ? {scratch:0,scalar:0} : {scratch,scalar};
}

// Count a sampled owner once per overlapping category. Top ten means
// the ten highest-CPU matching owners, never the ten largest bodies.
export function laneCosts(rows,totalMs) {
  check(Number.isFinite(totalMs) && totalMs > 0);
  const seen = new Set();
  const bin = () => ({owners:0,sites:0,percent:0});
  const retained = bin(), either = bin(), scratch = bin(), scalar = bin(), topTen = bin(), repeated = bin();
  for (const {id,ms,scratch:a,scalar:b} of [...rows].sort((x,y) => y.ms-x.ms)) {
    check([id,a,b,a+b].every(n => Number.isSafeInteger(n) && n >= 0) && !seen.has(id) &&
      Number.isFinite(ms) && ms >= 0);
    seen.add(id);
    function add(group,n) {
      ++group.owners;
      group.sites += n;
      group.percent += 100*ms/totalMs;
      check(Number.isSafeInteger(group.sites) && group.percent <= 100.001);
    }
    add(retained,a+b);
    if (!a && !b) continue;
    add(either,a+b);
    if (a) add(scratch,a);
    if (b) add(scalar,b);
    if (a+b >= 2) add(repeated,a+b);
    if (topTen.owners < 10) add(topTen,a+b);
  }
  return {retained,either,scratch,scalar,repeated,topTen};
}

// Only the first 100 ranks are guaranteed to have archived modules.
// Include sampled siblings only after verifying their own name, index
// and length in the same digest-checked module. Omitted CPU stays in
// the denominator, including code outside named Wasm fragments.
function screen(control,probe) {
  const {scene} = placementBlocks(control,probe);
  const {profile:{bodies},guest,folder} = control;
  const groups = new Map(), rows = [];
  for (const [rank,body] of bodies.entries()) {
    const key = body.name.slice(0,9);
    if (!groups.has(key)) groups.set(key,{members:[]});
    const group = groups.get(key);
    group.members.push(body);
    if (rank >= 100 && body.digest === undefined) continue;
    check(/^[a-f0-9]{64}$/.test(body.digest) && (!group.digest || group.digest === body.digest));
    group.digest = body.digest;
  }
  for (const {digest,members} of groups.values()) {
    if (!digest) continue;
    const bytes = readFileSync(join(folder,digest+'.wasm'));
    check(createHash('sha256').update(bytes).digest('hex') === digest);
    const module = readRegion(bytes);
    for (const {name,index,wasmBytes,id,ms} of members) {
      const owner = module.bodies.get(index);
      check(module.names.get(index) === name && owner?.code.length === wasmBytes);
      rows.push({id,ms,...laneSites(owner,module.imports)});
    }
  }
  return {scene,sampled:bodies.length,...laneCosts(rows,guest.thread.all.cpuMs)};
}

// Compare one high-CPU owner before and after changing only its paired
// stores. The retained module is already linked. No guest code executes.
// Keep both module copies and all machine-code traces private.
async function laneCode(control,excluded,out,worker,engine) {
  const {machineChrome} = await import('../../rust-regions/machine-chrome.mjs');
  const {readSelection} = await import('./compare.mjs');
  const {allocation} = await import('./fallback-counts.mjs');
  const bodies = control.profile.bodies;
  for (const [i,body] of bodies.slice(0,100).entries()) {
    if (body.entries.includes(excluded)) continue;
    const path = join(control.folder,body.digest+'.wasm');
    const input = readFileSync(path);
    check(createHash('sha256').update(input).digest('hex') === body.digest);
    const mod = readRegion(input);
    const old = mod.bodies.get(body.index);
    check(mod.names.get(body.index) === body.name && old?.code.length === body.wasmBytes);
    const {scratch,scalar} = laneSites(old,mod.imports);
    if (!scratch && !scalar) continue;
    const relocs = [...old.hints.keys()].map(offset => ({offset,kind:'hint'}));
    const {fragment,stats} = worker.run({code:old.code,relocs});
    if (!stats) continue;
    check(stats.lanes === scratch+scalar && replaceRegionBody(input,body.index,old).equals(input));
    const hints = new Map(fragment.relocs.map(({offset},i) => [offset,old.hints.get(relocs[i].offset)]));
    const output = replaceRegionBody(input,body.index,{code:fragment.code,hints});
    const candidate = join(out,'lane.wasm');
    writeFileSync(candidate,output,{flag:'wx',mode:0o600});
    async function report(file,info,key) {
      const dir = join(out,key);
      await machineChrome(file,info.index,dir,{noInline:true});
      const {evidence,text} = readSelection({browser:control.row.result.browser},info,dir);
      check(evidence.noInline && typeof evidence.jsVersion === 'string' && evidence.jsVersion.length > 0);
      engine.jsVersion ??= evidence.jsVersion;
      check(evidence.jsVersion === engine.jsVersion);
      let scalar = 0;
      const {counts} = allocation(text,new Set(mod.entries),() => ++scalar);
      const splats = (text.match(/\bX64FSplat\b/g) ?? []).length;
      const {spills,reloads} = counts.stackMoves;
      return {instructionBytes:evidence.instructionBytes,operations:counts.control.instructions,
        stores:counts.stateLike.fprWrites,scalar,splats,spills,reloads};
    }
    const before = await report(path,body,'before');
    const after = await report(candidate,{...body,wasmBytes:fragment.code.length,
      digest:createHash('sha256').update(output).digest('hex')},'after');
    return {scene:control.row.scene,rank:i+1,pairs:stats.lanes,before,after};
  }
  throw Error('No eligible retained FPR stores');
}

async function compareCode([reference,dir,out]) {
  const {verifiedStudy} = await import('../../rust-regions/placement-study.mjs');
  const {matchReference} = await import('../../rust-regions/placement-match.mjs');
  const {selectPublicPair} = await import('../../rust-regions/public-pair-selection.mjs');
  const {RegionWorker} = await import('../../rust-regions/lower.js');
  const {researchWorkerPath} = await import('../../rust-regions/routes.mjs');
  const bytes = readFileSync(researchWorkerPath);
  const worker = new RegionWorker(new WebAssembly.Module(bytes),'lanes');
  const engine = {workerSha256:createHash('sha256').update(bytes).digest('hex')};
  const history = verifiedStudy(reference);
  mkdirSync(out,{mode:0o700});
  let stamp;
  const summaries = [];
  for (const scene of 'ABCDE') {
    const ref = matchReference(history,reference,scene,true);
    const result = selectPublicPair(dir,scene,ref,stamp);
    stamp = result.stamp;
    const folder = join(out,scene);
    mkdirSync(folder,{mode:0o700});
    summaries.push(await laneCode(result.control,result.recipe.entry,folder,worker,engine));
  }
  writeFileSync(join(out,'identity.json'),JSON.stringify(engine),{flag:'wx',mode:0o600});
  for (const summary of summaries) console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === '--code' && args.length === 4) await compareCode(args.slice(1));
  else {
    if (!args.length || args.length > 2) throw Error('Expected PLACED_D_DIR [SCENE] or --code REFERENCE PLACED_D_DIR NEW_OUT');
    for (const report of blockReports(args,screen)) console.log(JSON.stringify(report));
  }
}
