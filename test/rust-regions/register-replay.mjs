// SPDX-License-Identifier: GPL-2.0-or-later
// Private replay. Retranslate only fully covered source ranges in the
// linked test core. Never execute retained guest code or saved modules.
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {registerRunRecipe} from '../desktop/machine/dispatch-costs.mjs';
import {load,paired,readSelection} from '../desktop/machine/compare.mjs';
import {allocation} from '../desktop/machine/fallback-counts.mjs';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {orderedMatch} from '../desktop/machine/weights.mjs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {machineChrome} from './machine-chrome.mjs';
import {nativeCounts} from './machine-instructions.mjs';
import {BatchPipeline} from './pipeline.js';
import {bindRegisterRuns} from './register-run-live.js';
import {registerModes,runProbe} from './register-routes.mjs';
import {directWorkerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok,stage) => { if (!ok) throw Error('Register replay failed at '+stage); };

// Count whole optimized functions. Including the retained slow arms makes
// these unsuitable for estimating the instruction count of a successful run.
async function inspect({profiles,native,out,recipe,byEntry,units}) {
  const pair = paired(native,profiles,'E');
  const {blocks} = load(native,'native','E').profile;
  mkdirSync(out,{mode:0o700});
  const jit = [], browser = [];
  for (const {entries,stores} of recipe.chains) {
    for (const [i,entry] of entries.entries()) {
      const ops = entries.slice(i).flatMap(pc => byEntry.get(pc).ops);
      const matches = blocks.filter(b => orderedMatch({entry,entries:[entry],ops},b));
      const near = matches.length === 1 ? nativeCounts(matches[0].near.bytes) : null;
      jit.push({stores,first:27+i,ops:ops.length,matches:matches.length,near});
    }
  }
  for (const {mode,group,bytes} of units) {
    const module = readRegion(bytes);
    const digest = hash(bytes), path = join(out,digest+'.wasm');
    writeFileSync(path,bytes,{flag:'wx',mode:0o600});
    for (const {entries,stores} of recipe.chains) {
      for (const [i,entry] of entries.entries()) {
        const ordinal = group.indexOf(byEntry.get(entry));
        if (ordinal === -1) continue;
        const index = module.inner+2+ordinal;
        const wasmBytes = module.bodies.get(index).code.length;
        const body = {digest,index,name:module.names.get(index),wasmBytes};
        const first = 27+i;
        const dest = join(out,[mode,stores ? 'save' : 'restore',first].join('-'));
        await machineChrome(path,index,dest);
        const {evidence,text} = readSelection(pair,body,dest);
        check(!evidence.noInline,'inlining settings');
        const {counts} = allocation(text,new Set(module.entries));
        browser.push({mode,stores,first,wasmBytes,optimized:evidence.instructionBytes,...counts});
      }
    }
  }
  check(browser.length === 4*jit.length,'machine coverage');
  return {jit,browser};
}

export async function replayRegisters([dispatch,reference,profiles,native,out],{core,api,translate,claimEntries,
    assembleRegion,coreAssembleOptions,patchRegionHeap}) {
  const m = core.module;
  const module = new WebAssembly.Module(readFileSync(new URL(
    '../../compiler/target/wasm32-unknown-unknown/release/examples/register_run.wasm',import.meta.url)));
  const worker = readFileSync(directWorkerPath);
  check(hash(worker) === JSON.parse(readFileSync(reference+'-audit.json')).worker,'worker');
  const batch = new WebAssembly.Module(worker);
  const recipe = await registerRunRecipe(dispatch,reference,profiles,'E');
  const {profile:{bodies}} = load(profiles,'transfer','E');
  const {profile,folder} = load(profiles,'browser','E');
  const samples = new Map(profile.bodies.map(b => [b.id,b.digest]));
  const byEntry = new Map(bodies.map((b,id) => [b.entries[0],{...b,digest:samples.get(id)}]));
  const groups = recipe.groups.map(group => group.map(pc => byEntry.get(pc)));
  const flat = groups.flat();
  const [ramBase,l1Base] = api.coreHeapBases(m);
  const {assemble} = coreAssembleOptions(m);
  check(assemble.chain && (api.coreAotKeyParts(m).codegenMask & (1<<16)),'chaining');
  const reports = [], units = [];
  const checks = registerModes.map(mode => bindRegisterRuns(m,api,module,{mode,recipe},
    runProbe(mode) ? instrumentSites : undefined));
  const pipeline = new BatchPipeline(batch);
  const raw = [];
  for (const b of flat) {
    const entry = b.entries[0], words = new Map(b.ops);
    check(words.size && words.size <= 256 && b.ops.every(([pc,w]) =>
      words.get(pc) === w && pc >= entry && pc < entry+4*words.size && pc%4 === 0),'source');
    const result = await translate(Array.from({length:words.size},(_,i) => words.get(entry+i*4)),{entry});
    check(result.fragment && same(result.fragment.entries,b.entries),'translation');
    for (const adapter of checks) adapter.capture(m,result,result);
    raw.push(result.fragment);
  }
  const claims = claimEntries(raw);
  check(claims.length === raw.length && claims.every((c,i) => same(c.entries,raw[i].entries)),'claims');
  const lowered = claims.map(f => pipeline.lower(f));
  check(lowered.every((f,i) => f.code.length === flat[i].bytes),'batch');
  for (const [i,mode] of registerModes.entries()) {
    const adapter = checks[i];
    let bytes = 0, at = 0;
    for (const group of mode === 'separate' ? groups : [flat]) {
      const end = at+group.length;
      const fragments = adapter.lower(claims.slice(at,end),lowered.slice(at,end));
      at = end;
      const result = assembleRegion(fragments,{...assemble,fragmentEntries:true});
      if (out && !runProbe(mode)) units.push({mode,group,bytes:result.bytes});
      check(WebAssembly.validate(result.bytes) && !result.hintsConflicting && !result.hintsDropped,'assembly');
      const entries = group.flatMap(b => b.entries).sort((a,b) => a-b);
      check(same(result.entries.map(r => r[0]),entries),'assembly entries');
      if (mode === 'separate') {
        const digest = group.find(b => b.digest)?.digest;
        check(/^[0-9a-f]{64}$/.test(digest),'retained module');
        const original = readFileSync(join(folder,digest+'.wasm'));
        check(hash(original) === digest,'original identity');
        const rebased = patchRegionHeap(Uint8Array.from(original),{ramBase,l1Base});
        check(same(rebased,result.bytes),'original bytes');
      }
      bytes += result.bytes.length;
    }
    const {source,emission,changed,added,markers} = await adapter.report();
    check(at === claims.length,'coverage');
    check(!i || source === reports[0].source,'source stability');
    if (mode === 'lanes') check(emission && emission !== reports[1].emission,'distinct SIMD emission');
    if (mode === 'scalar') check(emission === reports[1].emission,'scalar emission');
    if (runProbe(mode)) {
      const timed = reports.find(r => r.mode+'Probe' === mode);
      check(timed.emission === emission && timed.added === added && markers > 0,'probe emission');
    }
    reports.push({mode,source,emission,changed,added,markers,bytes});
  }
  const joint = reports.find(r => r.mode === 'joint');
  for (const r of reports) {
    if (!r.changed) continue;
    const growth = r.bytes-joint.bytes-r.added-r.markers;
    check(growth >= 4*r.changed && growth <= 8*r.changed+3,'framing');
  }
  const code = out && await inspect({profiles,native,out,recipe,byEntry,units});
  return {owners:claims.length,entries:claims.reduce((n,c) => n+c.entries.length,0),code,
    arms:reports.map(({source,emission,...summary}) => summary)};
}
