// SPDX-License-Identifier: GPL-2.0-or-later
// Private placement input. A nonzero block-start counter identifies a
// candidate site, not a completed call or a measured cost of that edge.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkActive, matchPlan} from './active-blocks.mjs';
import {load} from './compare.mjs';
import {retained} from './fallback-census.mjs';
import {recoverBlocks} from './multi-entry.mjs';
import {route} from './transfer-screen.mjs';
import {browserWeights} from './weights.mjs';

// Decode signed LI independently of route's shift-based module check.
export function linkedTarget(word, pc) {
  if (word >>> 26 !== 18 || !(word & 1)) return null;
  const li = word & 0x03fffffc;
  const displacement = li >= 0x02000000 ? li - 0x04000000 : li;
  return ((word & 2 ? 0 : pc) + displacement) >>> 0;
}

// Single-entry leaves have an exact ordered source capture, but are
// outside the multi-entry counter population.
function blocksOf(body) {
  const {entry, entries, ops} = body;
  if (entries.length !== 1) return recoverBlocks(body)?.blocks;
  if (!ops?.length || ops.length > 264 || ops.some(([pc, w], i) => {
    const branch = [16,18].includes(w >>> 26) ||
      (w >>> 26 === 19 && [16,528].includes(w >>> 1 & 1023));
    return pc !== entry + 4*i || (branch && i + 1 < ops.length);
  })) return null;
  return [ops.map(([,w]) => w)];
}

// Input profiles have already passed browserWeights and checkActive.
// A known secondary entry is insufficient. The assembler must keep the
// entire original owner, including every repeated occurrence in ANA1.
export function selectBranches(bodies, rows, counters, rank, keepLocal = false) {
  const caller = bodies[rank-1];
  const owners = [], edges = [];
  function identify(body) {
    const row = rows.find(r => r.body === body);
    const probe = counters.get(body?.name);
    if (!row || !body.digest || body.direct || !(body.ms > 0) ||
        body.entry !== body.entries[0] || !body.ops?.length ||
        body.ops.some(([pc]) => pc < 0x80000000 || pc >= 0x81800000))
      throw Error('Missing original placement owner');
    const blocks = blocksOf(body);
    if (!blocks || blocks.length !== row.sites.blocks.length ||
        (blocks.length > 1 && (!probe?.hits[0] || probe.hits.length !== blocks.length)))
      throw Error('Incomplete placement evidence');
    for (const pc of body.entries) {
      if (!row.contains(pc) || bodies.some(b => b !== body && b.entries.includes(pc)) ||
          rows.some(r => r.body.digest && r.body.digest !== body.digest && r.contains(pc)) ||
          [...counters.values()].some(b => b.name !== body.name && b.entries.includes(pc)))
        throw Error('Ambiguous placement ownership');
    }
    const digest = createHash('sha256').update(JSON.stringify(body.ops)).digest('hex');
    owners.push({entry:body.entry, entries:body.entries, lengths:blocks.map(b => b.length), digest});
    return {row, blocks, probe};
  }

  const {row, blocks, probe} = identify(caller);
  if (!probe) throw Error('Missing caller counters');
  for (const [block, words] of blocks.entries()) {
    if (!probe.hits[block]) continue;
    const pc = caller.entries[block] + 4*(words.length-1);
    const word = words.at(-1);
    const address = linkedTarget(word, pc);
    if (address === null) continue;
    const local = row.contains(address);
    const site = row.sites.blocks[block];
    if (site.guestCall !== 1 || route(word, pc, site, row.contains) !==
        (local ? 'localCall' : 'exitCall')) throw Error('Unverified linked branch');
    if (local && !keepLocal) continue;
    let target = owners.findIndex(o => o.entry === address);
    if (target === 0) throw Error('Self call is not a placement edge');
    if (target < 0) {
      const callee = bodies.find(b => b.entry === address);
      if (!callee || (callee.digest === caller.digest) !== local || owners.length === 5)
        throw Error('Missing or unsupported placement target');
      target = owners.length;
      identify(callee);
    }
    edges.push({block, target, ...(local && {originalLocal:true})});
  }
  if (!edges.some(e => !e.originalLocal)) throw Error('No reached external linked branches');
  return {owners, edges};
}

export function branchRecipe(control, probe, rank, keepLocal = false) {
  const {row, guest, profile, folder} = control;
  matchPlan(row, probe.row);
  browserWeights(profile, guest.thread);
  const {preparation, rustHits} = probe.row.result;
  checkActive(profile.bodies, guest.thread.all.cpuMs, probe.profile, preparation.prepared.rust, rustHits);
  const counters = new Map(probe.profile.bodies.map(b => [b.name,b]));
  const rows = [...retained(profile.bodies, d => readFileSync(join(folder, d+'.wasm')), true)];
  const {scene, inputs, cpus, siblings} = row;
  return {scene, inputs, cpus, siblings, ...selectBranches(profile.bodies, rows, counters, rank, keepLocal)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser, probes, scene, rank, out, flag] = process.argv.slice(2);
  if (!out || process.argv.length > 8 || !/^[A-E]$/.test(scene) || !/^[1-9]\d*$/.test(rank) ||
      (flag !== undefined && flag !== '--keep-local'))
    throw Error('Expected BROWSER COUNTERS SCENE RANK NEW_PRIVATE_FILE [--keep-local]');
  try {
    const control = load(browser, 'browser', scene), probe = load(probes, 'multi', scene);
    const recipe = branchRecipe(control, probe, Number(rank), !!flag);
    const caller = control.profile.bodies[rank-1];
    const {hits} = probe.profile.bodies.find(b => b.name === caller.name);
    const {owners, edges} = recipe;
    const ranks = owners.map(o => control.profile.bodies.findIndex(b => b.entry === o.entry) + 1);
    writeFileSync(out, JSON.stringify(recipe), {mode:0o600, flag:'wx'});
    console.log(JSON.stringify({scene, ranks, sites:edges.length,
      originalLocal:edges.filter(e => e.originalLocal).length,
      starts:edges.reduce((n,e) => n + hits[e.block], 0)}));
  } catch {
    throw Error('Could not verify or write private branch recipe');
  }
}
