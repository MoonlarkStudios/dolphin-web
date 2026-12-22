// SPDX-License-Identifier: GPL-2.0-or-later
// Private offline retranslation. Never install or execute this module.
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {installRam} from './expressions.js';
import {loadGroupBinder,loadGroupScanner,markLoadGroup} from './load-groups.js';
import {bindLoadProbe,loadDigest} from './load-live.js';
import {rebuildGroup,retainedGroup} from './retained-group.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok,where) => { if (!ok) throw Error('Load replay failed at '+where); };

export function loadRecipe({group,targets}) {
  return {owners:group.map(b => b.entries[0]),targets:targets.map(({owner,pc}) => ({owner,pc}))};
}

// Reuse the verified module and change only the depth test at the one
// frequent literal-load call. Do not compose with the word groups.
async function inspectOrder(out,{group,control,probe},claims,lowered,census,assembleBytes) {
  const {callerInlining} = await import('../desktop/machine/path-inlining.mjs');
  const {literalLoad} = await import('../desktop/machine/native-paths.mjs');
  const {normalFirst} = await import('./call-order.js');
  const caller = group.findIndex(b => b.id === control.profile.bodies[0].id);
  check(caller >= 0,'caller');
  const sites = group[caller].sites.filter(s => s.kind === 'direct' && s.local &&
    s.invoked >= 10_000_000 && group.some(b => b.entries[0] === s.target && literalLoad(b)));
  check(sites.length === 1 && sites[0].capped === 0,'literal');
  const [{pc}] = sites;
  mkdirSync(out,{mode:0o700});
  const results = [], identities = new Set();
  for (const mode of ['original','cap','normal']) {
    const arm = lowered.slice();
    if (mode !== 'original') {
      arm[caller] = normalFirst(census,mode)(claims[caller],lowered[caller],pc);
      check(arm[caller]?.code.length === lowered[caller].code.length,'call order');
    }
    const bytes = assembleBytes(arm);
    identities.add(hash(bytes));
    const code = await callerInlining(join(out,mode),control,probe,1,
      {bytes,normal:mode === 'normal' ? pc : null});
    results.push({mode,bytes:bytes.length,...code});
  }
  check(identities.size === 3 && results.every(r => r.bytes === results[0].bytes),'equal framing');
  return results;
}

// Rebuild the control from the batch input and the original scanner row.
// Follow the last helper, independent of the live binder's first heap
// anchor. Only the size of the uncomposed emission is needed.
function reconstructPadding(claim,final,row,added) {
  const [,from,to,loads] = row;
  const read = row[9 + 2*(loads-1)];
  const anchor = claim.relocs.findIndex(r => r.kind === 'import' && r.offset === read);
  check(anchor >= 0 && final.relocs[anchor]?.name === 'read_u32','padding anchor');
  const shift = final.relocs[anchor].offset-read;
  const start = from+shift, end = to+shift;
  check(start > 0 && start < end && end < final.code.length && added > 7 &&
    same(claim.code.subarray(from,to),final.code.subarray(start,end)),'padding source');
  const code = new Uint8Array(final.code.length+added).fill(1);
  code.set(final.code.subarray(0,start));
  code[start] = 0x41;
  const ram = installRam(code,start+1,final.heapBases[0]);
  code[start+6] = 0x1a;
  code.set(final.code.subarray(start,end),start+added-1);
  code.set(final.code.subarray(end),end+added);
  const relocs = final.relocs.map(r => ({...r,offset:r.offset +
    (r.offset < start ? 0 : r.offset < end ? added-1 : added)}));
  relocs.push(ram);
  return {fragment:{...final,code,relocs},start,fallback:start+added-1,stop:end+added-1};
}

// Check the whole assembled image too. Relocations, names, hints and all
// neighboring bodies must have the same bytes at the same offsets.
function checkPadding(guarded,padded,controls) {
  const expected = new Uint8Array(guarded);
  const {inner,bodies} = readRegion(expected);
  for (const [index,{fragment,start,fallback,stop}] of controls) {
    const code = bodies.get(inner+2+index)?.code;
    check(code?.length === fragment.code.length && code[start+6] === 0x21 &&
      code[fallback-1] === 5 && code[stop] === 11,'assembled guard');
    code.set(fragment.code.subarray(start+6,fallback),start+6);
    code[stop] = 1;
  }
  check(controls.size === 2 && padded.length === guarded.length && same(expected,padded),'padded image');
}

export async function replayLoads(args,context,{padded = false,codeDir} = {}) {
  const {api,core,analysis,census,identity,regionHash} = context;
  const [,,,,,out] = args;
  check(typeof padded === 'boolean' && !(padded && out) && (!codeDir || padded),'padding option');
  const retained = retainedGroup(args), {selection} = retained;
  const {group,targets} = selection;
  const bind = (mode,marker) =>
    bindLoadProbe(core.module,api,{analysis,census},loadRecipe(selection),marker,mode);
  const live = bind(undefined,instrumentSites);
  const trials = ['neither','first','second','both'].map(mode => [mode,bind(mode)]);
  const controls = new Map();
  if (padded) trials.push(['padded',bind('padded')]);
  const host = {identity,regionHash,readWords:(at,n) => readWords(core,at,n)};
  const bindings = new Map();
  const {matched,gaps,claims,lowered,bytes,retained:original,assembleBytes,entries} =
    await rebuildGroup(retained,context,(job,owner,words) => {
      live.capture(core.module,job,job);
      for (const [,trial] of trials) trial.capture(core.module,job,job);
      const target = targets.find(t => t.owner === owner.entries[0]);
      if (target) {
        const binder = loadGroupBinder(census,analysis,host,target.pc);
        bindings.set(target.owner,binder(job,words));
      }
    });
  if (out) return {scene:'D',order:await inspectOrder(out,selection,claims,lowered,census,assembleBytes)};
  const scan = loadGroupScanner(census);
  const candidate = lowered.slice(), marked = lowered.slice(), edits = [];
  const sites = targets.map(({owner,pc},i) => {
    const index = claims.findIndex(f => f.entry === owner);
    const claim = claims[index], final = lowered[index];
    const binding = bindings.get(owner);
    const slots = scan(claim.code,claim.code.length);
    check(slots?.[claim.entries.indexOf(pc)*16+3] === 3,'original pattern');
    const rawEdit = binding?.(claim);
    check(rawEdit?.sites.length === 1 && rawEdit.sites[0].loads === 3,'raw emission');
    if (padded) controls.set(index,reconstructPadding(claim,final,slots.subarray(claim.entries.indexOf(pc)*16),
      rawEdit.fragment.code.length-claim.code.length));
    const edit = binding(claim,final);
    check(edit?.sites.length === 1 && edit.sites[0].pc === pc && edit.sites[0].loads === 3,
      'composed emission');
    candidate[index] = edit.fragment;
    edits.push(edit.fragment);
    // Layout test only. These modules are neither installed nor executed.
    marked[index] = markLoadGroup(edit,0x10000000+i*48,instrumentSites);
    return {loads:edit.sites[0].loads,added:edit.fragment.code.length-final.code.length,
      markers:marked[index].code.length-edit.fragment.code.length};
  });
  const fromAdapter = live.lower(claims,lowered);
  const receipt = await live.report();
  check(receipt.emission === await loadDigest(edits) && receipt.added === sites[0].added+sites[1].added &&
    live.snapshot().every(n => !n),'live adapter');
  const guarded = assembleBytes(candidate), candidateBytes = guarded.length;
  check(assembleBytes(fromAdapter).length === candidateBytes+receipt.markers,'marked framing');
  // Reconstruct each counter-free timing arm independently. In particular,
  // neither owner may inherit a sibling's change from a previous trial.
  const arms = {};
  const images = new Map();
  const indexes = targets.map(t => claims.findIndex(f => f.entry === t.owner));
  for (const [mode,trial] of trials) {
    const expected = lowered.slice();
    if (mode === 'first' || mode === 'both') expected[indexes[0]] = edits[0];
    if (mode === 'second' || mode === 'both') expected[indexes[1]] = edits[1];
    if (mode === 'padded') for (const [i,control] of controls) expected[i] = control.fragment;
    const output = trial.lower(claims,lowered);
    const applied = await loadDigest(indexes.map(i => expected[i]));
    const assembled = assembleBytes(expected);
    if (mode === 'padded') {
      check(same(expected,output) && applied !== receipt.emission,'padded fragments');
      checkPadding(guarded,assembled,controls);
    }
    check(same(assembled,assembleBytes(output)) && same(await trial.report(),
      {mode,applied,emission:receipt.emission,markers:0,added:receipt.added}),'unmarked arm');
    arms[mode] = {applied,bytes:assembled.length};
    if (codeDir && ['neither','padded','both'].includes(mode)) images.set(mode,expected);
  }
  if (codeDir) {
    const {inspectLoadCode} = await import('./load-code.mjs');
    return inspectLoadCode(codeDir,context,selection,images,assembleBytes,original);
  }
  return {matched,gaps,owners:group.length,entries,bytes:bytes.length,sites,
    candidate:candidateBytes,marked:assembleBytes(marked).length,emission:receipt.emission,arms};
}
