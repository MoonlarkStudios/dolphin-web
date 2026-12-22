// SPDX-License-Identifier: GPL-2.0-or-later
// Private scene E replay. Historical ranks select the source, never the
// optimized function. Only aggregate instruction counts leave this process.
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {checkStudy, readRecord, schedule} from '../../rust-regions/call-study.mjs';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {callRecipe} from './call-recipe.mjs';
import {load, paired, readSelection} from './compare.mjs';
import {matchTiming} from './direct-code.mjs';
import {exactRegions} from './exact-regions.mjs';
import {readRegion} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';
import {verifyBrowserBuild} from './record.mjs';
import {replayRegion} from './region-code.mjs';

const hosts = {joint:'B', material:'M', live:'L', reuse:'R'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const prepared = pair => pair.source.result.preparation.prepared;
const read = (dir, name) => readFileSync(join(dir, name));
const hex = pc => pc.toString(16).padStart(8,'0');

function references(original, probes, recipe) {
  const ranks = recipe.owners.map(owner => {
    const found = original.rows.filter(row => row.body.entry === owner.entry);
    if (found.length !== 1) throw Error('Ambiguous original call profile');
    return found[0].rank;
  });
  if (!same(callRecipe(original, probes, ...ranks), recipe)) throw Error('Unmatched call recipe');
  const records = exactRegions(original, probes[0]);
  const selected = ranks.map(rank => records.find(r => r.exclusive && r.row.rank === rank));
  if (new Set(selected.flatMap(r => r.matches)).size !== 3) throw Error('Overlapping native blocks');
  return selected;
}

// The leaf can be absent from the sample. A sample for a different
// translation or one with incomplete source must never stand in for it.
export function callOwners(rows, originals, direct) {
  const matches = originals.map(({row:{body:before}}, i) => {
    const found = rows.filter(r => r.body.entries.some(pc => before.entries.includes(pc)));
    if (i && !found.length) return null;
    const body = found[0]?.body;
    if (found.length !== 1 || body.entry !== before.entry || !same(body.entries, before.entries) ||
        !same(body.ops, before.ops) || body.direct !== (direct && !i ? true : undefined) ||
        (direct && !i ? body.privateBytes : body.wasmBytes) !== before.wasmBytes)
      throw Error('Changed call source');
    return found[0];
  });
  const [caller, leaf] = matches;
  if (rows.filter(r => r.body.direct).length !== Number(direct) ||
      !/^[0-9a-f]{64}$/.test(caller.body.digest) ||
      (leaf?.body.digest !== undefined && leaf.body.digest !== caller.body.digest))
    throw Error('Missing or ambiguous call module');
  return matches;
}

// Authenticate the complete two-member installation even if the leaf
// received no CPU samples. Normalize heap addresses for comparison only.
// Chrome always receives the original retained module.
async function verifyModule(pair, originals, sampled, control) {
  const caller = sampled[0].body;
  const bytes = read(pair.folder, caller.digest + '.wasm');
  if (hash(bytes) !== caller.digest) throw Error('Changed call module');
  const {patchRegionHeap, regionModuleLayout} =
    await import('../../../libretro-build/host-regions/devices/aot-region-module.js');
  const mod = new WebAssembly.Module(bytes);
  const sections = WebAssembly.Module.customSections(mod, 'region-entry-fragments');
  const module = readRegion(patchRegionHeap(bytes, {ramBase:0, l1Base:65536}));
  const first = module.imports.length + 3;
  const pcs = originals.flatMap((r,i) => r.row.body.entries.map(pc => [pc,i])).sort(([a],[b]) => a-b);
  const rust = prepared(pair).rust;
  if (regionModuleLayout(mod) !== 0x225b3795 || sections.length !== 1 ||
      !same([...new Uint32Array(sections[0])], pcs.map(p => p[1])) ||
      !same([...module.entries], pcs.map(p => p[0])) || module.bodies.size !== (control ? 6 : 5))
    throw Error('Changed public call entries');
  for (const [i,record] of originals.entries()) {
    const {entry, wasmBytes} = record.row.body;
    const body = sampled[i]?.body, index = first+i;
    const name = 'r' + hex(pcs[0][0]) + '_f' + hex(entry);
    const size = module.bodies.get(index).code.length;
    if (module.names.get(index) !== name ||
        size !== (control && !i ? rust.publicBytes : wasmBytes) ||
        (body && (body.name !== name || body.index !== index || body.wasmBytes !== size)))
      throw Error('Unexpected call function identity');
  }
  if (control) {
    const sibling = first + 2;
    if (caller.privateIndex !== sibling || caller.privateOwner !== 0 ||
        module.names.get(sibling) !== 'paired_cold_0' || caller.privateBytes !== rust.privateBytes ||
        !same(module.imports, control.imports) ||
        !same(module.bodies.get(sibling), control.bodies.get(first)) ||
        !same(module.bodies.get(first+1), control.bodies.get(first+1)))
      throw Error('Changed private fallback or public leaf');
  }
  return module;
}

export function callTrials(host,manifest) {
  const id = hosts[host];
  const matches = [...schedule(manifest.cpus,manifest.plan).entries()].filter(([,t]) => t.id === id);
  if (matches.length !== 2 || manifest.plan === 'placement')
    throw Error('Expected two matched direct-study orders');
  return matches;
}

function verifyTiming(pair, folder, manifest) {
  verifyBrowserBuild(pair.source);
  for (const [i,trial] of callTrials(pair.source.host,manifest)) {
    const result = readRecord(manifest, trial, i, read(folder, trial.file));
    matchTiming(pair.source.result, result, trial.id !== 'B');
    const timed = result.preparation.prepared;
    if (!same(timed.call, prepared(pair).call) || !same(timed.blockInputs, prepared(pair).blockInputs))
      throw Error('Different sampled and timed call inputs');
  }
}

export function matchCallPlan(original, joint, pair, recipe) {
  const a = original.source, b = pair.source;
  const baseline = prepared(joint), p = prepared(pair);
  compareGuest(a.result.guest,b.result.guest);
  if (pair.scene !== 'E' || original.browser !== pair.browser || a.cpus !== b.cpus ||
      a.inputs !== b.inputs || !same(a.siblings,b.siblings) || original.builds[0] !== pair.builds[0] ||
      !same(original.native,pair.native) || original.perTick !== pair.perTick ||
      p.call?.grouped !== true || p.call.recipe !== recipe || !/^[0-9a-f]{64}$/.test(p.call.inventory) ||
      prepared(original).planDigest === p.planDigest ||
      ['call','regionCompiler','blockInputs','planDigest','entries','modules','compiled','total',
        'deferred','refused'].some(k => !same(baseline[k],p[k])))
    throw Error('Different call profile settings');
}

async function replay(pair, row, entries, out, noInline) {
  const {body, rank, browser} = row;
  await machineChrome(join(pair.folder, body.digest + '.wasm'), body.index, out, {noInline});
  const {evidence, text} = readSelection(pair, body, out);
  if (evidence.noInline !== noInline) throw Error('Different inlining setting');
  const {counts} = allocation(text, new Set(entries));
  return {rank, namedMsPerGuestSecond:browser, wasmBytes:body.wasmBytes,
    optimizedBytes:evidence.instructionBytes, codeBytes:evidence.codeBytes, ...counts};
}

// Static code size across public functions. Inlining can duplicate
// instructions. This sum never estimates the executed instruction count.
export function publicCode(caller, leaf, direct) {
  if (!direct && !leaf) return null;
  const rows = direct ? [caller] : [caller, leaf];
  const sum = f => rows.reduce((n,r) => n + f(r),0);
  return {bodies:rows.length, wasmBytes:sum(r => r.wasmBytes), optimizedBytes:sum(r => r.optimizedBytes),
    instructions:sum(r => r.control.instructions), indirectCalls:sum(r => r.chrome.indirectCalls),
    gprReads:sum(r => r.stateLike.gprReads), gprWrites:sum(r => r.stateLike.gprWrites),
    downcountReads:sum(r => r.chrome.downcountReads), downcountWrites:sum(r => r.chrome.downcountWrites),
    spills:sum(r => r.stackMoves.spills), reloads:sum(r => r.stackMoves.reloads)};
}

async function main([native, browser, first, second, profiles, timing, out, option]) {
  if (!out || process.argv.length > 10 || (option !== undefined && option !== '--no-inline'))
    throw Error('Invalid options');
  checkStudy(timing);
  const manifest = JSON.parse(read(timing, 'suite.json'));
  const original = paired(native,browser,'E');
  const probes = [first,second].map(dir => load(dir,'multi','E'));
  const refs = references(original, probes, JSON.parse(read(timing,'recipe.json')));
  const arms = {};
  const variants = manifest.plan === 'reuse' ? ['joint','live','reuse'] : ['joint','material','live'];
  for (const host of variants) {
    const pair = paired(native,profiles,'E',host);
    matchCallPlan(original, arms.joint?.pair ?? pair, pair, manifest.recipe);
    verifyTiming(pair,timing,manifest);
    const rows = callOwners(pair.rows,refs,host !== 'joint');
    const module = await verifyModule(pair, refs, rows, arms.joint?.module);
    arms[host] = {pair, rows, module};
  }
  const noInline = option === '--no-inline';
  mkdirSync(out, {mode:0o700});
  const result = {scene:'E', noInline, original:{}};
  for (const [i,r] of refs.entries()) {
    const key = i ? 'leaf' : 'caller';
    result.original[key] = await replayRegion(original,r.row,r.matches,join(out,'original-'+key),noInline);
  }
  const blocks = refs.flatMap(r => r.matches);
  const parts = Object.values(result.original);
  result.native = {blocks:blocks.length, msPerGuestSecond:refs[0].native+refs[1].native,
    ...Object.fromEntries(Object.keys(parts[0].native).map(k => [k,parts[0].native[k]+parts[1].native[k]]))};
  for (const [host,{pair,rows,module}] of Object.entries(arms)) {
    const [caller, leaf] = rows;
    // The two Rust public callers each include the specialized leaf. Never
    // add its independently callable C++ body's instructions to that path.
    const named = caller.browser + (leaf?.browser ?? 0);
    const arm = {threadMsPerGuestSecond:pair.total, sampledPublicMsPerGuestSecond:named,
      caller:await replay(pair, caller, module.entries, join(out,host+'-caller'), noInline),
      leaf:leaf ? await replay(pair, {...leaf, body:{...leaf.body, digest:caller.body.digest}},
        module.entries, join(out,host+'-leaf'), noInline) : null};
    result[host] = {...arm, publicCode:publicCode(arm.caller, arm.leaf, host !== 'joint')};
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2))));
  } catch {
    console.error('Private call replay failed. Expected NATIVE ORIGINAL_BROWSER PROBE1 PROBE2 ' +
      'GROUPED_PROFILES CALL_STUDY NEW_OUT [--no-inline]');
    process.exitCode = 1;
  }
}
