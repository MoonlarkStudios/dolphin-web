// SPDX-License-Identifier: GPL-2.0-or-later
// Join cumulative CPU and transfer captures by exact post-claim ownership.
// Earlier block counters require the same ordered source and block cuts.
// They establish prior visits only, never CPU fractions within an owner.
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {checkLowering} from '../../rust-regions/gameplay.mjs';
import {checkActive,matchPlan} from './active-blocks.mjs';
import {load} from './compare.mjs';
import {studyTransfers} from './transfers.mjs';
import {browserWeights,multiEntryMemory} from './weights.mjs';

const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function history(control,original,multi) {
  const {row} = original;
  matchPlan(row,multi.row);
  if (row.scene !== control.row.scene || row.inputs !== control.row.inputs ||
      row.result.browser !== control.row.result.browser || row.cpus !== control.row.cpus ||
      !same(row.siblings,control.row.siblings)) throw Error('Different historical replay');
  compareGuest(control.guest,original.guest);
  browserWeights(original.profile,original.guest.thread);
  const {preparation,rustHits} = multi.row.result;
  checkActive(original.profile.bodies,original.guest.thread.all.cpuMs,multi.profile,
    preparation.prepared.rust,rustHits);
  const prior = new Map(multi.profile.bodies.map(b => [b.entries[0],b]));
  if (prior.size !== multi.profile.bodies.length) throw Error('Ambiguous historical owner');
  return prior;
}

export function placementBlocks(control,probe,original,multi) {
  const {drift,skipped} = studyTransfers(control,probe);
  const {placement,scene,result} = control.row;
  const p = result.preparation.prepared.placement;
  if (placement?.id !== 'D' || !digest(placement.recipe) || !digest(placement.build) ||
      !same(placement,probe.row.placement) || !same(p,probe.row.result.preparation.prepared.placement) ||
      p?.applied !== true || !digest(p.batch?.digest) || p.batch.fragments !== probe.profile.bodies.length)
    throw Error('Expected matching cumulative placement captures');
  checkLowering('rust',{...p.batch,mode:'timing',pass:'batch'},'batch');
  const prior = original || multi ? history(control,original,multi) : null;

  // Use exact destination labels, including secondary entries. Count all
  // callers (even unsampled). A successful external lookup supplies a
  // handle, but cannot prove the entry guard passed. Do not add indirect
  // target frequencies or transfers out of the prefix to this count.
  const inbound = new Map();
  for (const owner of probe.profile.bodies) for (const site of owner.sites) {
    if (site.kind !== 'direct') continue;
    const n = site.local ? site.invoked : site.chained;
    inbound.set(site.target,(inbound.get(site.target) ?? 0)+n);
  }

  const rows = [];
  for (const body of control.profile.bodies) {
    if (!multiEntryMemory(body)) continue;
    const {id,entries,ops} = body;
    const {lengths,sites} = probe.profile.bodies[id];
    const old = prior?.get(body.entry);
    const matched = !!old && same(entries,old.entries) && same(ops,old.ops) && same(lengths,old.lengths);
    let at = 0;
    for (const [i,n] of lengths.entries()) {
      const words = ops.slice(at,at+n).map(([,word]) => word);
      at += n;
      const site = sites.find(s => s.pc === entries[i]);
      rows.push({id,ordinal:i,percent:100*body.ms/control.guest.thread.all.cpuMs,
        words,
        routed:inbound.get(entries[i]) ?? 0,direct:site?.invoked ?? 0,
        indirect:site?.kind === 'indirect' ? site.first+site.second+site.other : 0,
        matched,visits:matched ? old.hits[i] : 0});
    }
  }


  return {scene,drift,skipped,rows};
}

export function blockReports([dir,...args],evaluate,requireHistory = false) {
  const scene = args.length % 2 ? args.shift() : undefined;
  if (!dir || (scene !== undefined && !/^[A-E]$/.test(scene)) || args.length > 2 || (requireHistory && args.length !== 2))
    throw Error('Expected PLACED_D_DIR [SCENE] [ORIGINAL_BROWSER_DIR ORIGINAL_MULTI_DIR]');
  let identity;
  const results = [];
  for (const key of scene ?? 'ABCDE') {
    try {
      const records = [load(dir,'browser',key),load(dir,'transfer',key)];
      if (args.length) records.push(load(args[0],'browser',key),load(args[1],'multi',key));
      const builds = records.map(({row}) => [row.build,row.placement?.build,row.result.browser,row.cpus,row.siblings]);
      identity ??= builds;
      if (!same(identity,builds)) throw Error('Mixed capture settings');
      results.push(evaluate(...records));
    } catch {
      throw Error('Could not verify block screen for scene '+key);
    }
  }
  return results;
}
