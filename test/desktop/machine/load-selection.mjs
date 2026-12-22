// SPDX-License-Identifier: GPL-2.0-or-later
// Private inputs for a two-site replay. Only aggregate counts and whole-owner
// CPU percentages may leave the study. Never print the selected records.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {load} from './compare.mjs';
import {readRegion} from './fallback-census.mjs';
import {placementBlocks} from './placement-blocks.mjs';
import {verifyRow} from './placement-replay.mjs';
import {spanClassifier} from './word-spans.mjs';

function check(ok) {
  if (!ok) throw Error('Inconsistent load selection');
}

// A retained module authenticates every member of the assembly unit,
// including cold owners absent from the CPU sample. Keep transfer order
// and source occurrences, which may have holes or overlapping suffixes.
function verifyGroup(group,samples,read) {
  check(group.length === 10 && group.every((b,i) => b.id === group[0].id+i && b.ops?.length));
  const byId = new Map(samples.map(b => [b.id,b]));
  const digests = new Set(group.map(b => byId.get(b.id)?.digest).filter(d => d !== undefined));
  const [digest] = digests;
  check(digests.size === 1 && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
  const module = read(digest);
  const entries = group.flatMap(b => b.entries).sort((a,b) => a-b);
  check(module.bodies.size === group.length+3 && same(Array.from(module.entries),entries) &&
    module.names.get(module.inner) === group[0].name.slice(0,9)+'_inner');
  for (const [i,body] of group.entries()) {
    const index = module.inner+2+i, sample = byId.get(body.id);
    check(module.names.get(index) === body.name && module.bodies.get(index)?.code.length === body.bytes &&
      (!sample || sample.index === index));
  }
}

export function leadingTriples(rows,classify) {
  return rows.filter(r => r.matched && r.visits >= 10_000_000 &&
    classify(r.words).some(s => s.start === 0 && s.length === 3 && s.loads === 3 &&
      s.accesses === 3 && s.adjacent === 3)).sort((a,b) => b.visits-a.visits);
}

// placementBlocks already checked the replay, unique ownership, sampled
// identities and full source. A matched row has exactly the historical
// entries, ordered instructions and analyzer lengths for the whole owner.
export function selectLoads(rows,bodies,samples,classify,read) {
  const candidates = leadingTriples(rows,classify);
  check(candidates.length === 2 && candidates[0].id !== candidates[1].id);
  const key = bodies[candidates[0].id].name.slice(0,9);
  const group = [];
  for (const [id,body] of bodies.entries()) {
    if (body.name.slice(0,9) === key) group.push({...body,id});
  }
  verifyGroup(group,samples,read);
  const targets = candidates.map(row => {
    const {id,ordinal,words,visits,routed,percent} = row;
    const body = group.find(b => b.id === id);
    check(body && Number.isSafeInteger(ordinal) && ordinal >= 0 &&
      body.lengths[ordinal] === words.length && samples.some(s => s.id === id) &&
      Number.isSafeInteger(visits) && Number.isSafeInteger(routed) && routed >= 0 &&
      Number.isFinite(percent) && percent >= 0 && percent <= 100);
    const pc = body.entries[ordinal];
    const start = body.lengths.slice(0,ordinal).reduce((sum,n) => sum+n,0);
    check(same(body.ops.slice(start,start+words.length),words.map((word,i) => [pc+4*i,word])));
    return {owner:body.entries[0],pc,visits,routed,percent};
  });
  check(targets[0].owner !== targets[1].owner);
  return {group,targets};
}

export function loadSelection(paths,reference) {
  try {
    check(Array.isArray(paths) && paths.length === 3 && paths.every(p => typeof p === 'string' && p));
    const [dir,original,multi] = paths;
    const control = load(dir,'browser','D'), probe = load(dir,'transfer','D');
    if (reference) {
      const stamp = control.row.placement.build;
      for (const run of [control,probe]) verifyRow(reference,'D',run,stamp);
    }
    const {rows} = placementBlocks(control,probe,load(original,'browser','D'),load(multi,'multi','D'));
    const selection = selectLoads(rows,probe.profile.bodies,control.profile.bodies,spanClassifier(),digest => {
      const bytes = readFileSync(join(control.folder,digest+'.wasm'));
      check(createHash('sha256').update(bytes).digest('hex') === digest);
      return readRegion(bytes);
    });
    return {...selection,control,probe};
  } catch {
    // File, decoding and validation errors may include private data.
    throw Error('Could not verify scene D load selection');
  }
}
