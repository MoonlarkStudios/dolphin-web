// SPDX-License-Identifier: GPL-2.0-or-later
// Offline screen only. A prior hit at block start cannot establish that
// every later transfer executed, was cached RAM or had a removable guard.
import {blockClassifier} from './block-classifier.mjs';
import {pathToFileURL} from 'node:url';
import {blockReports,placementBlocks} from './placement-blocks.mjs';

function check(ok) {
  if (!ok) throw Error('Invalid word span evidence');
}

export function spanClassifier() {
  return blockClassifier('word_spans',(start,length,accesses,loads,adjacent,bytes) => {
    check(length >= accesses && accesses >= 2 && loads <= accesses &&
      adjacent > 0 && adjacent <= accesses && bytes >= 4 && bytes <= 65536 && bytes%4 === 0);
    return {start,length,accesses,loads,adjacent,bytes};
  });
}

const screens = {
  two:s => s.accesses >= 2,
  pair:s => s.accesses === 2,
  triple:s => s.accesses === 3,
  entryLoads:s => s.start === 0 && s.length <= 4 && s.loads === s.length,
  entryTriple:s => s.start === 0 && s.length === 3 && s.loads === 3,
  sameWord:s => s.bytes === 4,
  fourLoads:s => s.accesses >= 4 && s.accesses === s.loads,
  fourStores:s => s.accesses >= 4 && s.loads === 0,
  four:s => s.accesses >= 4,
  uninterrupted:s => s.accesses >= 4 && s.length === s.accesses,
  interleaved:s => s.accesses >= 4 && s.length > s.accesses,
  newFour:s => s.accesses >= 4 && s.adjacent < 4,
  entry:s => s.accesses >= 4 && s.start === 0
};

function add(a,b) {
  check(Number.isSafeInteger(b) && b >= 0 && Number.isSafeInteger(a+b));
  return a+b;
}

// Count a block's visits once per screen and the CPU of each owner once,
// even across overlapping entries. Only the opportunity counts multiply
// visits by the number of accesses. No part of the owner's CPU is prorated.
export function spanCosts(rows,classify) {
  const triples = [];
  const byScreen = Object.fromEntries(Object.keys(screens).map(name =>
    [name,{owners:new Map(),blocks:0,visits:0,spans:0,loads:0,stores:0,possibleChecks:0,largest:0}]));
  let unmatched = 0, cold = 0, reached = 0;
  for (const {words,matched,visits,id,percent,routed} of rows) {
    if (!matched) {
      ++unmatched;
      continue;
    }
    check(Number.isSafeInteger(visits) && visits >= 0 && Number.isFinite(percent) && percent >= 0);
    if (!visits) {
      ++cold;
      continue;
    }
    ++reached;
    const spans = classify(words);
    if (spans.some(screens.entryTriple)) {
      check(Number.isSafeInteger(routed) && routed >= 0);
      triples.push({visits,routed,percent,operations:words.length});
    }
    for (const [key,select] of Object.entries(screens)) {
      const chosen = spans.filter(select);
      if (!chosen.length) continue;
      const result = byScreen[key];
      check(!result.owners.has(id) || result.owners.get(id) === percent);
      result.owners.set(id,percent);
      ++result.blocks;
      result.visits = add(result.visits,visits);
      let possible = 0;
      for (const {accesses,loads} of chosen) {
        result.spans = add(result.spans,visits);
        result.loads = add(result.loads,loads*visits);
        result.stores = add(result.stores,(accesses-loads)*visits);
        possible = add(possible,(accesses-1)*visits);
      }
      result.possibleChecks = add(result.possibleChecks,possible);
      result.largest = Math.max(result.largest,possible);
    }
  }
  const summary = {unmatched,cold,reached};
  for (const [key,{owners,...stats}] of Object.entries(byScreen)) {
    const percent = [...owners.values()].reduce((n,v) => n+v,0);
    check(percent <= 100.001 && add(stats.loads,stats.stores)-stats.spans === stats.possibleChecks);
    summary[key] = {owners:owners.size,percent,...stats};
  }
  // Report direct transfers to the exact label from the cumulative
  // transfer diagnostic separately from earlier block visits.
  summary.leadingTriples = triples.sort((a,b) => b.visits-a.visits).slice(0,2);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const classify = spanClassifier();
  const report = (...records) => {
    const {scene,drift,skipped,rows} = placementBlocks(...records);
    return {scene,drift,skipped,...spanCosts(rows,classify)};
  };
  for (const row of blockReports(process.argv.slice(2),report,true)) console.log(JSON.stringify(row));
}
