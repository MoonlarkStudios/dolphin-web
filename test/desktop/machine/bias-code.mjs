// SPDX-License-Identifier: GPL-2.0-or-later
// Compile only. The retained five-pass modules supply historical CPU ranks
// and installed heap constants. Never run these diagnostic replacements.
import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {RegionWorker} from '../../rust-regions/lower.js';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {matchReference} from '../../rust-regions/placement-match.mjs';
import {verifiedStudy} from '../../rust-regions/placement-study.mjs';
import {selectPublicPair} from '../../rust-regions/public-pair-selection.mjs';
import {biasTemplate} from '../../rust-regions/relocations.js';
import {researchWorkerPath} from '../../rust-regions/routes.mjs';
import {readSelection} from './compare.mjs';
import {readRegion,replaceRegionBody,walkSites} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function check(ok) {
  if (!ok) throw Error('Invalid signed guard diagnostic');
}

// Linking has consumed the original relocation table. Recover the offset
// of each matching heap immediate strictly at a decoded guard boundary.
// This does not attest the original relocation kind or the linked address.
export function biasRelocations({code,hints},imports) {
  const relocs = Array.from(hints.keys(),offset => ({offset,kind:'hint'}));
  const guards = new Set();
  walkSites(code,imports,hints,{
    onInstruction(active,at,op,arg) {
      if (!active || op !== 0x20 || arg !== 1) return;
      const match = biasTemplate(code,at);
      if (match) {
        guards.add(at);
        relocs.push({offset:match.heap,kind:'heap'});
      }
    }
  });
  return {guards,relocs};
}

// A sign bit may be held in a register across many blocks. Only credit
// a direct immediate or a constant explicitly moved into the operand by
// this instruction's gap. Report all XORs too, without inferring dataflow
// across earlier instructions, control merges or stack reloads.
export function biasInstructions(text) {
  const constants = new Set();
  let xor32 = 0, signXorLowerBound = 0, unsignedLimits = 0, signedLimits = 0;
  const lines = text.split('\n');
  for (const [i,line] of lines.entries()) {
    const constant = /^CST#\d+: (v\d+) = -2147483648$/.exec(line.trimEnd());
    if (constant) constants.add(constant[1]);
    if (/\bX64Cmp32\b/.test(line)) {
      if (/#25165820\b/.test(line)) ++unsignedLimits;
      if (/#-2122317828\b/.test(line)) ++signedLimits;
    }
    if (!/\bX64Xor32\b/.test(line)) continue;
    ++xor32;
    const operands = /\bX64Xor32 (\S+) (\S+)\s*$/.exec(line);
    if (!operands) continue;
    const signs = new Set(['#-2147483648']);
    const gap = /^\s*\d+: gap \(([^()]*)\) \(([^()]*)\)\s*$/.exec(lines[i-1]);
    check(gap);
    for (const group of gap.slice(1)) {
      for (const move of group.split(';')) {
        const [to,from] = move.trim().split(' = ');
        if (!from) continue;
        const source = /^\[constant:(v\d+)\]$/.exec(from);
        if (source && constants.has(source[1])) signs.add(to);
        else signs.delete(to);
      }
    }
    if (signs.has(operands[1]) || signs.has(operands[2])) ++signXorLowerBound;
  }
  return {xor32,signXorLowerBound,unsignedLimits,signedLimits};
}

async function report(file,body,entries,browser,engine,out) {
  await machineChrome(file,body.index,out,{noInline:true});
  const {evidence,text} = readSelection({browser},body,out);
  check(evidence.noInline && typeof evidence.jsVersion === 'string' && evidence.jsVersion.length > 0);
  engine.jsVersion ??= evidence.jsVersion;
  check(evidence.jsVersion === engine.jsVersion);
  const {counts} = allocation(text,new Set(entries));
  const {spills,reloads} = counts.stackMoves;
  return {instructionBytes:evidence.instructionBytes,codeBytes:evidence.codeBytes,
    operations:counts.control.instructions,spills,reloads,...biasInstructions(text)};
}

async function compare({control,recipe},worker,engine,out) {
  const {folder,row,profile,guest} = control;
  for (const [index,body] of profile.bodies.slice(0,100).entries()) {
    if (body.entries.includes(recipe.entry)) continue;
    const path = join(folder,body.digest+'.wasm');
    const input = readFileSync(path);
    check(hash(input) === body.digest);
    const mod = readRegion(input), old = mod.bodies.get(body.index);
    check(mod.names.get(body.index) === body.name && old?.code.length === body.wasmBytes);
    const {guards,relocs} = biasRelocations(old,mod.imports);
    if (!guards.size) continue;
    const {fragment,stats} = worker.run({code:old.code,relocs});
    if (!stats) continue;
    check(stats.biases > 0 && stats.biasSites.length === stats.biases &&
      stats.biasSites.every(at => guards.has(at)) && fragment.code.length === body.wasmBytes &&
      replaceRegionBody(input,body.index,old).equals(input));
    const hints = new Map();
    for (const [i,{kind,offset}] of fragment.relocs.entries()) {
      if (kind === 'hint') hints.set(offset,old.hints.get(relocs[i].offset));
    }
    const output = replaceRegionBody(input,body.index,{code:fragment.code,hints});
    check(!output.equals(input));
    const candidate = join(out,'bias.wasm');
    writeFileSync(candidate,output,{flag:'wx',mode:0o600});
    const inspect = (file,info,key) => report(file,info,mod.entries,row.result.browser,engine,join(out,key));
    const before = await inspect(path,body,'before');
    const after = await inspect(candidate,{...body,digest:hash(output)},'after');
    return {scene:row.scene,rank:index+1,ownerPercent:100*body.ms/guest.thread.all.cpuMs,
      templates:guards.size,biases:stats.biases,wasmBytes:body.wasmBytes,before,after};
  }
  throw Error('No eligible retained word guards');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [reference,dir,out] = process.argv.slice(2);
  if (process.argv.length !== 5 || !out) throw Error('Expected REFERENCE PLACED_D_DIR NEW_OUT');
  const bytes = readFileSync(researchWorkerPath);
  const worker = new RegionWorker(new WebAssembly.Module(bytes),'bias');
  const engine = {workerSha256:hash(bytes)};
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
    summaries.push(await compare(result,worker,engine,folder));
  }
  writeFileSync(join(out,'identity.json'),JSON.stringify(engine),{flag:'wx',mode:0o600});
  for (const summary of summaries) console.log(JSON.stringify(summary));
}
