// SPDX-License-Identifier: GPL-2.0-or-later
// Private training input. Keep each scene's ownership and address space
// independent. CPU belongs to whole owners in the unmodified replay.
import {pathToFileURL} from 'node:url';
import {load} from './compare.mjs';
import {studyTransfers} from './transfers.mjs';

function u32(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw Error('Placement weight out of bounds');
  return n;
}

// Apply predictability per site, before pooling transfers. Never assign
// the residual bin to a known destination. The probe records the first
// two distinct destinations, which need not be in frequency order.
function observed(site) {
  if (site.kind === 'direct')
    return [site.target,site.local ? site.invoked : site.chained];
  const visits = u32(site.first+site.second+site.other);
  const dominant = Math.max(site.first,site.second);
  if (visits < 100000 || 100*dominant < 99*visits) return [null,0];
  return [site.first > site.second ? site.target1 : site.target2,dominant];
}

export function extractPlacement(control,probe) {
  // Validates both plans and the unique post-claim roster, including
  // secondary entries, sampled body identities and resolver outcomes.
  studyTransfers(control,probe);
  const {scene,inputs,cpus,siblings,result} = control.row;
  const roster = probe.profile.bodies;
  const groups = new Set(), byEntry = new Map();
  let previous;
  const owners = roster.map(({name,entries}) => {
    const id = name.slice(0,9);
    if (id !== previous) {
      if (groups.has(id)) throw Error('Discontiguous placement module');
      groups.add(id);
      previous = id;
    }
    const entry = entries[0];
    for (const pc of entries) byEntry.set(pc,entry);
    return {entry,entries:entries.slice(),group:groups.size-1,cpuUs:0};
  });
  for (const sample of control.profile.bodies)
    owners[sample.id].cpuUs = u32(Math.round(1000*sample.ms));

  const edges = [];
  for (const [i,{sites}] of roster.entries()) {
    const from = owners[i].entry, sums = new Map();
    for (const site of sites) {
      const [pc,weight] = observed(site);
      const to = byEntry.get(pc);
      if (!weight || to === undefined || to === from) continue;
      const {kind} = site;
      const key = 2*to + Number(kind === 'indirect');
      const edge = sums.get(key) ?? {from,to,transfers:0,kind};
      edge.transfers = u32(edge.transfers+weight);
      sums.set(key,edge);
    }
    for (const edge of sums.values()) edges.push(edge);
  }
  edges.sort((a,b) => a.from-b.from || a.to-b.to ||
    Number(a.kind === 'indirect')-Number(b.kind === 'indirect'));
  return {scene,inputs,cpus,siblings:siblings.slice(),browser:result.browser,
    planDigest:result.preparation.prepared.planDigest,builds:[control.row.build,probe.row.build],owners,edges};
}

export function placementProfile(dir,scene) {
  if (typeof scene !== 'string' || !/^[A-E]$/.test(scene)) throw Error('Expected a placement scene');
  try {
    return extractPlacement(load(dir,'browser',scene),load(dir,'transfer',scene));
  } catch {
    // Neither parser excerpts nor paths belong in operator output.
    throw Error('Could not verify placement profile');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir,scene] = process.argv.slice(2);
  if (process.argv.length !== 4) throw Error('Expected MACHINE_DIR SCENE');
  const {owners,edges} = placementProfile(dir,scene);
  console.log(JSON.stringify({scene,owners:owners.length,modules:owners.at(-1).group+1,
    direct:edges.filter(e => e.kind === 'direct').length,
    indirect:edges.filter(e => e.kind === 'indirect').length}));
}
