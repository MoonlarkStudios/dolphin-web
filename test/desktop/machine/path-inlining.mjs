// SPDX-License-Identifier: GPL-2.0-or-later
// Isolated eager compilation. The normal call and its depth-cap tail
// share a destination, but have separate Wasm call-site ordinals.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {readSelection} from './compare.mjs';
import {readRegion,readSites} from './fallback-census.mjs';
import {allocation} from './fallback-counts.mjs';

function check(ok) {
  if (!ok) throw Error('Unverified caller inlining');
}

// Include imports and tail calls when numbering. Require every positive
// decision to agree with both the opcode and the original function index.
export function inlineDecisions(calls,events) {
  const chosen = new Set();
  for (const {site,target,tail} of events) {
    check(Number.isSafeInteger(site) && site >= 0 && site < calls.length &&
      !chosen.has(site) && calls[site].target === target && calls[site].tail === tail);
    chosen.add(site);
  }
  return (block,target,normalFirst = false,ordinary = target) => {
    const sites = calls.flatMap((c,i) => c.block === block &&
      (c.target === target || c.target === ordinary) ? [i] : []);
    if (normalFirst) sites.reverse();
    check(sites.length === 2 && calls[sites[0]].tail && !calls[sites[1]].tail &&
      calls[sites[0]].target === target && calls[sites[1]].target === ordinary);
    return {capInline:chosen.has(sites[0]),normalInline:chosen.has(sites[1])};
  };
}

export async function callerInlining(out,control,probe,rank,replay) {
  const body = {...control.profile.bodies[rank-1]};
  check(body?.digest && body.entries.length > 0);
  let path = join(control.folder,body.digest+'.wasm');
  if (replay) {
    body.digest = createHash('sha256').update(replay.bytes).digest('hex');
    path = out+'.wasm';
    writeFileSync(path,replay.bytes,{flag:'wx',mode:0o600});
  }
  const module = readRegion(readFileSync(path));
  const {code,hints} = module.bodies.get(body.index);
  if (replay?.split) {
    check(replay.split.callerIndex === body.index && replay.split.bodyBytes === code.length);
    body.wasmBytes = code.length;
  }
  const calls = [];
  const {blocks} = readSites(code,module.imports,hints,false,undefined,(block,target,tail) =>
    calls.push({block,target,tail}));
  check(blocks.length === body.entries.length);
  const trace = await machineChrome(path,body.index,out,{traceInlining:true});
  const {evidence,text} = readSelection({browser:control.row.result.browser},body,out);
  check(!evidence.noInline && trace.nodes === evidence.nodes &&
    JSON.stringify(trace.inlining) === JSON.stringify(evidence.inlining));
  const decision = inlineDecisions(calls,evidence.inlining);
  const {counts} = allocation(text,new Set(module.entries));
  const owners = probe.profile.bodies;
  const sites = [];
  for (const s of owners[body.id].sites) {
    if (s.kind !== 'direct' || !s.local) continue;
    const callee = owners.find(b => b.entries.includes(s.target));
    const target = [...module.names].find(([,name]) => name === callee?.name)?.[0];
    const block = blocks[body.entries.indexOf(s.pc)];
    check(target > module.inner+1 && block?.guestCall === 1);
    const split = replay?.split?.pc === s.pc ? replay.split : null;
    if (split) check(split.publicIndex === target && split.privateIndex !== target &&
      module.names.get(split.privateIndex) === body.name.replace('_f','_return_'));
    sites.push({ops:callee.ops?.length ?? null,entries:callee.entries.length,
      capped:s.capped,invoked:s.invoked,resumed:s.resumed,
      ...decision(block,target,replay?.normal === s.pc,split?.privateIndex)});
  }
  if (replay?.split) check(owners[body.id].sites.some(s => s.kind === 'direct' && s.local && s.pc === replay.split.pc));
  return {rank,instructionBytes:evidence.instructionBytes,nodes:evidence.nodes,
    decisions:evidence.inlining.length,allocatedCalls:counts.calls,sites,
    ...(replay?.detail ? {stack:counts.stackMoves,state:counts.stateLike,control:counts.control,
      frame:counts.frame,blocks:counts.chrome.blocks} : {})};
}
