// SPDX-License-Identifier: GPL-2.0-or-later
// Extend the two-owner recipe only after a second observation of each
// outgoing edge. Both transfers are still guarded at execution time.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {pathToFileURL} from 'node:url';
import {load} from './compare.mjs';
import {studyTransfers} from './transfers.mjs';

function describe({entries,lengths,ops}) {
  const digest = createHash('sha256').update(JSON.stringify(ops)).digest('hex');
  return {entry:entries[0],entries,lengths,digest};
}

function select(control, probe, pair, parent) {
  studyTransfers(control,probe);
  const owners = new Map(probe.profile.bodies.map(b => [b.entries[0],b]));
  const path = [parent,...pair.owners].map(o => owners.get(o.entry));
  const ranks = new Set(control.profile.bodies.filter(b => b.digest).map(b => b.name));
  if (path.some(b => !b?.ops || !ranks.has(b.name)) ||
      new Set(path.map(b => b.name.slice(0,9))).size !== 3 ||
      !same(path.slice(1).map(describe),pair.owners)) throw Error('Missing ranked parent path');
  let block;
  for (const [i,b] of path.slice(0,2).entries()) {
    const sites = b.sites.filter(s => {
      const n = s.first+s.second+s.other;
      return s.kind === 'indirect' && n >= 100000 &&
        (s.first >= 0.99*n && s.target1 === path[i+1].entries[0] ||
          s.second >= 0.99*n && s.target2 === path[i+1].entries[0]);
    });
    if (sites.length !== 1) throw Error('Unconfirmed indirect site');
    const j = b.entries.indexOf(sites[0].pc);
    const n = b.lengths.slice(0,j+1).reduce((a,t) => a+t,0);
    if (j < 0 || b.ops[n-1][1] !== 0x4e800421 ||
        b.entries.indexOf(b.entries[j]+4*b.lengths[j]) <= j || (i && j !== 0))
      throw Error('Missing forward continuation');
    if (!i) block = j;
  }
  return {owners:path.map(describe),edges:[{block,target:1}]};
}

export function parentRecipe(control, first, second, pair, rank) {
  const {inputs,cpus,siblings,scene} = control.row;
  const parent = control.profile.bodies[rank-1];
  if (!parent?.digest || !Number.isSafeInteger(rank) || pair.inputs !== inputs ||
      cpus !== pair.cpus || !same(siblings,pair.siblings) || pair.owners.length !== 2 ||
      first.row.build !== second.row.build || first.row.code === second.row.code)
    throw Error('Missing independent parent evidence');
  const a = select(control,first,pair,parent), b = select(control,second,pair,parent);
  if (!same(a,b)) throw Error('Inconsistent parent selection');
  return {scene,inputs,cpus,siblings,...a};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser,first,second,scene,rank,file,out] = process.argv.slice(2);
  if (process.argv.length !== 9 || !/^[A-E]$/.test(scene) || !/^[1-9]\d*$/.test(rank))
    throw Error('Expected BROWSER TRANSFERS REPEAT SCENE RANK PAIR PRIVATE_RECIPE');
  try {
    const recipe = parentRecipe(load(browser,'browser',scene),load(first,'transfer',scene),
      load(second,'transfer',scene),JSON.parse(readFileSync(file)),Number(rank));
    writeFileSync(out,JSON.stringify(recipe),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({scene,rank:Number(rank),sites:recipe.edges.length}));
  } catch {
    throw Error('Could not verify or write private parent recipe');
  }
}
