// SPDX-License-Identifier: GPL-2.0-or-later
// This diagnostic keeps guest identities and module bytes local. Normal
// benchmark reports still contain only whole-thread and aggregate weights.
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join, resolve, sep} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {parentMachines} from './routes.mjs';
import {regionProfile} from '../desktop/region-profile.mjs';
import {checkCompiler} from './gameplay.mjs';

const bodyName = /^r[0-9a-f]{8}_f[0-9a-f]{8}$/;
const save = (file, bytes) => writeFileSync(file, bytes, {flag:'wx', mode:0o600});
const close = (a,b) => Math.abs(a - b) < 0.001;

export function uniqueNames(pairs, nodes, core) {
  const map = new Map();
  for (const [name, id] of pairs) {
    if (id !== map.size || map.has(name) || !bodyName.test(name)) throw Error('Invalid machine identity');
    map.set(name, id);
  }
  const owners = new Map();
  for (const {callFrame:{functionName:name, scriptId}} of nodes) {
    if (!map.has(name)) continue;
    if (!scriptId || scriptId === core || (owners.has(name) && owners.get(name) !== scriptId))
      map.delete(name);
    else owners.set(name, scriptId);
  }
  return new Map([...map].filter(([name]) => owners.has(name)));
}

let names;
export async function sample(profile, page) {
  if (names || profile.coverage) throw Error('Machine sampler requires one isolated launch');
  const pairs = await page.evaluate(() => window.machineNames());
  const coverage = uniqueNames(pairs, profile.profile.nodes, profile.scriptId);
  names = new Map([...coverage].map(([name, id]) => [id, name]));
  return {...profile, coverage, memoryHelpers:process.env.BENCH_RUST_PASS === undefined};
}

function weights(p) {
  const {unmappedMs, unmappedFragments, byFlagsMs} = p.coverage;
  const entries = Object.entries(byFlagsMs).map(([id, ms]) => {
    if (String(+id) !== id || !Number.isSafeInteger(+id) || +id < 0 || !Number.isFinite(ms) || ms < 0)
      throw Error('Invalid sampled function');
    return [+id, ms];
  });
  if (!Number.isFinite(unmappedMs) || unmappedMs < 0 || !Number.isSafeInteger(unmappedFragments) ||
      unmappedFragments < 0 || (!unmappedFragments && unmappedMs) ||
      p.fragments.functions !== entries.length + unmappedFragments ||
      !close(entries.reduce((n, [,ms]) => n + ms, unmappedMs), p.estimatedMs.fragment))
    throw Error('Unaccounted browser CPU');
  return new Map(entries);
}

export function rankedWeights(thread) {
  regionProfile(thread);
  const all = weights(thread.all.cpuProfile);
  const periods = thread.periods.map(p => weights(p.all.cpuProfile));
  if (!all.size || periods.some(group => [...group.keys()].some(id => !all.has(id))))
    throw Error('Missing aggregate CPU sample');
  return [...all].map(([id, ms]) => {
    const periodMs = periods.map(group => group.get(id) ?? 0);
    if (!close(periodMs.reduce((n, x) => n + x, 0), ms)) throw Error('Inconsistent sampled periods');
    return {id, ms, periodMs};
  }).sort((a,b) => b.ms - a.ms || a.id - b.id);
}

function privateDirectory() {
  const out = resolve(process.env.BENCH_MACHINE_DIR);
  const folder = lstatSync(out);
  if (!folder.isDirectory() || (folder.mode & 0o077) || realpathSync(out) !== out ||
      !out.startsWith(realpathSync('test-results') + sep))
    throw Error('Expected a private machine profile directory under test-results');
  return out;
}

export async function savePaired(page) {
  const out = privateDirectory();
  const bodies = await page.evaluate(() => window.pairedBodies());
  save(join(out, 'code.json'), JSON.stringify({version:1, bodies}));
}

// These snapshots include all verified instrumented owners, even those
// without visits. Bound the message size and leave source data private.
export async function saveMulti(page, count) {
  const out = privateDirectory();
  if (!Number.isSafeInteger(count) || count < 1 || count > 262144)
    throw Error('Invalid multi-entry roster');
  const bodies = [];
  for (let start = 0; start < count; start += 64) {
    const n = Math.min(64, count - start);
    const rows = await page.evaluate(([i, size]) => window.multiBodies(i, size), [start, n]);
    if (!Array.isArray(rows) || rows.length !== n) throw Error('Incomplete multi-entry roster');
    bodies.push(...rows);
  }
  const channels = await page.evaluate(() => window.transferChannels?.());
  save(join(out, 'code.json'), JSON.stringify({version:1, bodies, channels}));
}

// Sampling can miss a public fallback or a fully inlined owner. Retain
// the three proven owners separately, without assigning them CPU time.
export async function parentBodies(page, pass, recipe, changed, sampled, retain) {
  const {owners, scene} = JSON.parse(recipe);
  if (scene !== 'E' || owners?.length !== 3 || !parentMachines.includes(pass))
    throw Error('Invalid parent capture');
  const pairs = await page.evaluate(() => window.machineNames());
  const selected = owners.map(({entry}) => {
    const suffix = '_f' + entry.toString(16).padStart(8, '0');
    const matches = pairs.filter(([name]) => name.endsWith(suffix));
    if (matches.length !== 1) throw Error('Ambiguous parent identity');
    return matches[0];
  });
  const ids = selected.map(([,id]) => id);
  const rows = await page.evaluate(ids => window.machineBodies(ids), ids);
  const live = pass === 'parentLive';
  const direct = live ? 1 : pass === 'parentTriple' ? -1 : 0;
  if (rows.length !== 3 || new Set(ids).size !== 3 || changed.size !== Number(direct >= 0))
    throw Error('Incomplete parent capture');
  const result = rows.map(({module, ...info}, i) => {
    const owner = owners[i], id = ids[i];
    if (info.name !== selected[i][0] || info.entry !== owner.entry ||
        !same(info.entries, owner.entries) || !info.ops ||
        createHash('sha256').update(JSON.stringify(info.ops)).digest('hex') !== owner.digest ||
        changed.has(id) !== (i === direct) || info.direct !== (i === direct ? true : undefined) ||
        (info.privateIndex !== undefined) !== (live && i === 1))
      throw Error('Changed parent source or placement');
    const digest = retain(module);
    const prior = sampled.find(row => row.id === id);
    if (prior) {
      const {ms, periodMs, digest:saved, ...body} = prior;
      if ((saved !== undefined && saved !== digest) || !same(body,{id,...info}))
        throw Error('Parent sample differs from retained module');
      prior.digest = digest;
    }
    return {id,...info,digest};
  });
  const [parent,caller,leaf] = result;
  if ((parent.digest !== caller.digest) !== live || caller.digest !== leaf.digest ||
      leaf.index !== caller.index+1 || (!live && caller.index !== parent.index+1) ||
      (live && (caller.privateOwner !== 0 || caller.privateIndex !== leaf.index+1)))
    throw Error('Unexpected parent module layout');
  return result;
}

export async function saveBodies(page, thread, prepared) {
  const out = privateDirectory();
  checkCompiler(prepared.regionCompiler);
  const ranked = rankedWeights(thread);
  const changed = new Set(await page.evaluate(() => window.machineReplacements()));
  if (changed.size !== (prepared.rust?.changed ?? 0)) throw Error('Mismatched machine replacements');
  const bodies = [], written = new Set();
  function retain(module) {
    const bytes = Buffer.from(module, 'base64');
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (!written.has(digest)) {
      if (!WebAssembly.validate(bytes)) throw Error('Invalid assembled module');
      save(join(out, digest + '.wasm'), bytes);
      written.add(digest);
    }
    return digest;
  }
  // Each module holds several functions. Keep the entire module so that
  // an isolated compiler replay sees the same imports and call targets.
  for (let i = 0; i < ranked.length;) {
    const capture = i < 100 || changed.has(ranked[i].id);
    // Retain sampled replacements even when they drop below rank 100.
    let end = Math.min(ranked.length, i + (capture ? 4 : 64));
    if (!capture) {
      for (let j = i + 1; j < end; ++j) if (changed.has(ranked[j].id)) {
        end = j;
        break;
      }
    }
    const rows = ranked.slice(i, end);
    const ids = rows.map(r => r.id);
    const raw = await page.evaluate(([ids, capture]) => window.machineBodies(ids, capture), [ids, capture]);
    if (raw.length !== rows.length) throw Error('Missing machine body');
    for (const [j, {module, ...info}] of raw.entries()) {
      const row = rows[j];
      if (names.get(row.id) !== info.name || !info.name || Boolean(module) !== capture ||
          changed.has(row.id) !== Boolean(info.direct))
        throw Error('Machine output identity mismatch');
      if (capture) info.digest = retain(module);
      bodies.push({...row, ...info});
    }
    i += rows.length;
  }
  const {unmappedMs, unmappedFragments} = thread.all.cpuProfile.coverage;
  const profile = {version:1, unmappedMs, unmappedFragments, bodies};
  const pass = process.env.BENCH_RUST_PASS;
  if (parentMachines.includes(pass)) {
    const recipe = readFileSync(process.env.BENCH_CALL_RECIPE);
    if (createHash('sha256').update(recipe).digest('hex') !== prepared.call?.recipe)
      throw Error('Changed parent recipe');
    profile.parentOwners = await parentBodies(page, pass, recipe, changed, bodies, retain);
  }
  save(join(out, 'code.json'), JSON.stringify(profile));
  for (const window of [thread, ...thread.periods]) delete window.all.cpuProfile.coverage;
}
