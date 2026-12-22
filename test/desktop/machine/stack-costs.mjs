// SPDX-License-Identifier: GPL-2.0-or-later
// Screen sampled multi-entry functions in cumulative placement captures.
// Weights include the entire function and overlap across screens. Routing
// and prior block-entry counters come from separate diagnostic launches.
import {pathToFileURL} from 'node:url';
import {blockReports,placementBlocks} from './placement-blocks.mjs';

const threshold = 100000;
const displacement = word => word << 16 >> 16;
const frame = n => n > 0 && n % 8 === 0;

// One block prefix, with the LR in r0 and the back chain in r1.
// Both orders save LR at old SP + 4. They have distinct fault states.
export function stackPrefix(words) {
  const first = words[0] >>> 16 === 0x9421; // stwu r1,d(r1)
  const update = words[first ? 0 : 2], move = words[first ? 1 : 0], store = words[first ? 2 : 1];
  const bytes = -displacement(update);
  if (update >>> 16 !== 0x9421 || !frame(bytes) || move !== 0x7c0802a6 ||
      store >>> 16 !== 0x9001 || displacement(store) !== 4 + (first ? bytes : 0)) return null;
  return first ? 'updateFirst' : 'saveFirst';
}

// Independently screen the final four operations. No inference that
// this return is reached by, or reverses, a particular save.
export function stackSuffix(words) {
  const [load,x,y,branch] = words.slice(-4);
  const move = 0x7c0803a6; // mtlr r0
  const add = x === move ? y : x;
  return branch === 0x4e800020 && (x === move || y === move) && add >>> 16 === 0x3821 &&
    frame(displacement(add)) && load >>> 16 === 0x8001 && displacement(load) === displacement(add)+4;
}

function screen(rows,test = () => true) {
  const matches = rows.filter(test);
  const owners = new Map(matches.map(b => [b.id,b.percent]));
  return {owners:owners.size,blocks:matches.length,
    percent:[...owners.values()].reduce((a,b) => a+b,0)};
}

const total = (rows,key) => rows.reduce((n,b) => n+b[key],0);
function priorVisits(rows) {
  return {visits:total(rows,'visits'),hot:screen(rows,b => b.visits >= threshold)};
}

function routes(rows) {
  return {...screen(rows),routed:total(rows,'routed'),hotRouted:screen(rows,b => b.routed >= threshold),
    tailDirect:total(rows,'direct'),tailIndirect:total(rows,'indirect'),
    hotTail:screen(rows,b => b.direct+b.indirect >= threshold)};
}

export function stackCosts(control,probe,original,multi) {
  const {scene,drift,skipped,rows} = placementBlocks(control,probe,original,multi);
  for (const row of rows) {
    row.prefix = stackPrefix(row.words);
    row.suffix = stackSuffix(row.words);
    row.length = row.words.length;
  }
  const prefixes = rows.filter(b => b.prefix), suffixes = rows.filter(b => b.suffix);
  const prefix = {...routes(prefixes),saveFirst:routes(prefixes.filter(b => b.prefix === 'saveFirst')),
    updateFirst:routes(prefixes.filter(b => b.prefix === 'updateFirst'))};
  const suffix = {...screen(suffixes),standalone:screen(suffixes,b => b.length === 4)};
  const report = {scene,threshold,drift,skipped,multiMemory:screen(rows),prefix,suffix};
  if (original || multi) report.history = {matched:screen(rows,b => b.matched),unmatched:screen(rows,b => !b.matched),
    prefix:priorVisits(prefixes),suffix:priorVisits(suffixes)};
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const report of blockReports(process.argv.slice(2),stackCosts)) console.log(JSON.stringify(report));
}
