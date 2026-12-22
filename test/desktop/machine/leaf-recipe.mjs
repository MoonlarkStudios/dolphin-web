// SPDX-License-Identifier: GPL-2.0-or-later
// Local input for a guarded call crossing a former module boundary.
// The analysis stays independent of all scored launches.
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {load} from './compare.mjs';
import {studyTransfers} from './transfers.mjs';

function candidates(control, probe, caller) {
  studyTransfers(control,probe);
  const {bodies} = probe.profile;
  const origin = bodies.find(b => b.name === caller.name);
  const edges = [];
  let target;
  for (const s of origin.sites) {
    if (s.kind !== 'indirect') continue;
    const n = s.first+s.second+s.other;
    if (n < 100000 || Math.max(s.first,s.second) < 0.99*n) continue;
    const pc = s.first > s.second ? s.target1 : s.target2;
    const leaf = bodies.find(b => b.entries[0] === pc);
    if (leaf?.entries.length !== 1 || leaf.ops?.length !== 1 ||
        leaf.ops[0][1] !== 0x4e800020 || leaf.name.slice(0,9) === origin.name.slice(0,9)) continue;
    const block = origin.entries.indexOf(s.pc);
    const end = s.pc + 4*origin.lengths[block];
    if (block < 0 || origin.entries.indexOf(end) <= block ||
        !control.profile.bodies.some(b => b.name === leaf.name && b.digest) ||
        (target && target !== leaf)) throw Error('Unsupported leaf selection');
    target = leaf;
    edges.push({block,target:1});
  }
  if (!target) throw Error('No suitable guarded return');
  const owners = [origin,target].map(({entries,lengths,ops}) => ({
    entry:entries[0],entries,lengths,
    digest:createHash('sha256').update(JSON.stringify(ops)).digest('hex')
  }));
  return {owners,edges};
}

export function leafRecipe(control, first, second, rank) {
  const caller = control.profile.bodies[rank-1];
  if (!Number.isSafeInteger(rank) || !caller?.ops || !caller.digest ||
      first.row.build !== second.row.build || first.row.code === second.row.code)
    throw Error('Expected a sampled caller and two independent transfer replays');
  const a = candidates(control,first,caller);
  const b = candidates(control,second,caller);
  if (!same(a,b)) throw Error('Inconsistent guarded return evidence');
  const {scene,inputs,cpus,siblings} = control.row;
  return {scene,inputs,cpus,siblings,...a};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser,first,second,scene,rank,out] = process.argv.slice(2);
  if (process.argv.length !== 8 || !/^[A-E]$/.test(scene) || !/^[1-9]\d*$/.test(rank))
    throw Error('Expected BROWSER TRANSFERS REPEAT SCENE RANK PRIVATE_RECIPE');
  try {
    const selection = leafRecipe(load(browser,'browser',scene),load(first,'transfer',scene),
      load(second,'transfer',scene),Number(rank));
    writeFileSync(out,JSON.stringify(selection),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({scene,rank:Number(rank),sites:selection.edges.length}));
  } catch {
    throw Error('Could not verify or write private leaf recipe');
  }
}
