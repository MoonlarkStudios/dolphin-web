// SPDX-License-Identifier: GPL-2.0-or-later
// Join verified dispatch P/H runs to an earlier cumulative CPU capture.
// CPU is for entire sampled sources. These separate windows cannot assign
// CPU to an exit, prove a stub lookup succeeded or measure a saving.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {selectDispatch} from '../../rust-regions/dispatch-evidence.mjs';
import {gatherSchedule,gatherStudy} from '../../rust-regions/gather-study.mjs';
import {ledger} from '../../rust-regions/placement-study.mjs';
import {load} from './compare.mjs';
import {readRegion} from './fallback-census.mjs';
import {verifyRoster} from './placement-replay.mjs';
import {studyTransfers} from './transfers.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const prepared = result => result.preparation.prepared;
const check = ok => { if (!ok) throw Error('Inconsistent dispatch captures'); };

// Independently reproduce the unmarked return_call bytes committed by H.
// The predicted PC is a signed i32.const and the function index is unsigned.
function timing(pc,index) {
  check(Number.isSafeInteger(index) && index > 0 && index <= 65535);
  const bytes = [0x20,0,0x28,2,0,0x41];
  let n = pc | 0;
  while (n < -64 || n > 63) {
    bytes.push(128 | n & 127);
    n >>= 7;
  }
  bytes.push(n & 127,0x46,4,0x40,0x20,0,0x12);
  while (index >= 128) {
    bytes.push(128 | index & 127);
    index >>>= 7;
  }
  return [...bytes,index,0x0b];
}

// The transfer run preserved all post-claim owners in assembly order.
// Any sampled function in that module pins its first fragment index.
// Other modules need no index if they never host a selected source.
function ownership(bodies,samples) {
  const groups = new Map(), owners = new Map();
  const byId = new Map(samples.map(b => [b.id,b]));
  let group;
  const roster = bodies.map(({name,entries},id) => {
    const key = name.slice(0,9);
    if (key !== group?.key) {
      check(!groups.has(key));
      group = {key,count:0};
      groups.set(key,group);
    }
    const ordinal = group.count++;
    const sample = byId.get(id);
    if (sample) {
      const first = sample.index-ordinal;
      check(Number.isSafeInteger(first) && first >= 4 && (group.first ?? first) === first);
      group.first = first;
    }
    const owner = {entry:entries[0],group,ordinal,sample,body:bodies[id]};
    for (const pc of entries) {
      check(!owners.has(pc));
      owners.set(pc,owner);
    }
    return owner;
  });
  return {roster,owners};
}

function totals(rows,totalMs) {
  const sampled = rows.filter(r => r.sample);
  const sum = (list,fn) => list.reduce((n,r) => n+fn(r),0);
  return {sites:rows.length,visits:sum(rows,r => r.visits),hits:sum(rows,r => r.hits),
    sampledSources:sampled.length,wholeSourcePercent:100*sum(sampled,r => r.sample.ms)/totalMs,
    unsampledHits:sum(rows.filter(r => !r.sample),r => r.hits)};
}

// Require the entire r14..r31 helper, including cold entry points and
// the plain return. Each part is a whole public owner. An interior entry,
// unknown instruction or extra operation makes this partition unsuitable.
function wordChain(start,owners) {
  const opcode = start.body.ops?.[0]?.[1] >>> 26;
  if (opcode !== 32 && opcode !== 36) return;
  const parts = [];
  let pc = start.entry, reg = 14;
  while (reg <= 32) {
    const part = owners.get(pc);
    if (!part || part.entry !== pc) return;
    const {ops,entries} = part.body;
    if (!ops?.length || entries.length !== 1) return;
    parts.push(part);
    for (const [address,word] of ops) {
      const matches = reg === 32 ? word === 0x4e800020 :
        word >>> 26 === opcode && (word >>> 21 & 31) === reg && (word >>> 16 & 31) === 11 &&
          (word << 16 >> 16) === 4*(reg-32);
      if (!matches || address !== pc ||
          (pc !== part.entry && owners.has(pc))) return;
      ++reg;
      pc += 4;
    }
  }
  return {direction:opcode === 32 ? 'load' : 'store',parts};
}

// Only linked call sites have transfer records. The targets below are
// independent points of entry, not evidence that an entire suffix ran.
function incoming(parts,roster) {
  const entries = new Set(parts.map(p => p.entry)), reached = new Set();
  const counts = {activeSites:0,invoked:0,local:0,chained:0,nested:0,resumed:0,
    propagated:0,mismatched:0,knownIndirect:0};
  for (const {body} of roster) for (const s of body.sites) {
    if (s.kind === 'indirect') {
      if (entries.has(s.target1)) counts.knownIndirect += s.first;
      if (entries.has(s.target2)) counts.knownIndirect += s.second;
    } else if (entries.has(s.target) && s.invoked) {
      ++counts.activeSites;
      reached.add(s.target);
      if (s.local) counts.local += s.invoked;
      for (const key of ['invoked','chained','nested','resumed','propagated','mismatched'])
        counts[key] += s[key];
    }
  }
  return {...counts,directEntries:reached.size};
}

function wordChains(roster,owners,training,counters,totalMs) {
  const train = new Map(training.map(row => [row[0],row]));
  const modules = new Set(), shared = new Set(), chains = [];
  const adjacent = {hits:0,unverifiedHits:0,updateStoreHits:0};
  for (const start of roster) {
    const counter = counters.get(start.entry);
    if (counter?.target === start.entry+4) {
      const {ops} = start.body;
      adjacent.hits += counter.hits;
      if (!ops) adjacent.unverifiedHits += counter.hits;
      else if (ops.length === 1 && ops[0][1] >>> 26 === 37) adjacent.updateStoreHits += counter.hits;
    }
    const chain = wordChain(start,owners);
    if (!chain) continue;
    const {parts,direction} = chain;
    const groups = new Set(parts.map(p => p.group));
    for (const g of groups) {
      if (modules.has(g)) shared.add(g);
      modules.add(g);
    }
    const tail = parts.at(-1), links = parts.slice(0,-1);
    const localAfter = [], selectedAfter = [], verified = [];
    let visits = 0, next = 0, hitsIntoTail = 0, hitsLastTwo = 0;
    for (const [i,{entry,group,sample}] of links.entries()) {
      const target = parts[i+1], local = group === target.group;
      if (local) localAfter.push(i+1);
      const [,n,a,x,b,y] = train.get(entry);
      visits += n;
      next += (a === target.entry ? x : 0)+(b === target.entry ? y : 0);
      const h = counters.get(entry);
      if (h?.target === target.entry) {
        if (target === tail) hitsIntoTail += h.hits;
        if (i >= links.length-2) hitsLastTwo += h.hits;
        verified.push({...h,sample,local});
        selectedAfter.push(i+1);
      }
    }
    const exposure = rows => 100*rows.reduce((n,p) => n+(p.sample?.ms ?? 0),0)/totalMs;
    // Positions are one-based owner numbers, not guest identifiers. The
    // tail includes blr and its final dispatch may be bypassed on return.
    chains.push({direction,ownerLengths:parts.map(p => p.body.ops.length),
      modules:groups.size,localAfter,selectedAfter,
      sampledOwners:parts.filter(p => p.sample).length,wholeOwnerPercent:exposure(parts),
      tailSampled:!!tail.sample,tailPercent:exposure([tail]),
      training:{visits,knownNext:next,tailDispatches:train.get(tail.entry)[1]},
      selected:{...totals(verified,totalMs),hitsIntoTail,hitsLastTwo},
      selectedLocal:totals(verified.filter(v => v.local),totalMs),
      transfers:incoming(parts,roster)});
  }
  return {adjacent,chains,modules:modules.size,sharedModules:shared.size};
}

// P and H have already passed dispatchEvidence. Replay the candidate
// digest in assembly order, which differs from sorted probe counter order.
function classify(P,H,bodies,samples,totalMs) {
  const train = prepared(P).dispatchExit, verify = prepared(H).dispatchExit;
  const recipe = selectDispatch(P.rustDispatch);
  const {roster,owners} = ownership(bodies,samples);
  const sources = roster.map(b => b.entry).sort((a,b) => a-b);
  check(train.mode === 'train' && verify.mode === 'verify' && train.skipped === 0 && verify.skipped === 0 &&
    train.sites === sources.length && verify.sites === train.sites &&
    train.roster === verify.roster && train.sources === verify.sources && train.sources === hash(sources) &&
    same(sources,P.rustDispatch.map(r => r[0])) && P.rustHits === P.rustDispatch.reduce((n,r) => n+r[1],0) &&
    hash(recipe) === verify.recipe &&
    recipe.length === H.rustDispatch.length);
  const counters = new Map();
  for (const [i,[source,target]] of recipe.entries()) {
    const row = H.rustDispatch[i];
    check(Array.isArray(row) && row.length === 7);
    const [entry,visits,pc1,hits,pc2,b,misses] = row;
    check(source === entry && pc1 === 0 && pc2 === 0 && b === 0 &&
      [visits,hits,misses].every(n => Number.isSafeInteger(n) && n >= 0) && hits+misses === visits);
    counters.set(source,{target,visits,hits});
  }

  const records = [], candidate = [];
  for (const {entry,group,sample} of roster) {
    if (!counters.has(entry)) continue;
    const {target,visits,hits} = counters.get(entry);
    const destination = owners.get(target);
    const local = destination?.group === group;
    const index = group.first + (local ? destination.ordinal : -1);
    candidate.push([entry,index,timing(target,index)]);
    records.push({sample,visits,hits,local,unowned:!destination});
  }
  check(hash(candidate) === verify.candidate);
  const aggregate = rows => totals(rows,totalMs);
  const all = aggregate(records);
  const local = aggregate(records.filter(r => r.local));
  const external = aggregate(records.filter(r => !r.local));
  check(all.sites === recipe.length && local.sites === verify.local && external.sites === verify.external &&
    all.visits === H.rustHits && Number.isSafeInteger(all.visits) && all.hits > 0);
  records.sort((a,b) => b.hits-a.hits);
  const share = n => 100*aggregate(records.slice(0,n)).hits/all.hits;
  return {all,local,external,unownedWithinExternal:aggregate(records.filter(r => r.unowned)),
    hitPercent:{top1:share(1),top5:share(5),top10:share(10)},
    wordChains:wordChains(roster,owners,P.rustDispatch,counters,totalMs)};
}

// Use only the original cumulative installation. Both marked links must
// have identical compiler, queue and full input/output placement receipts.
// Compare installed sizes after removing only the measured marker growth.
export function dispatchCosts(profile,P,H,control,transfer) {
  studyTransfers(control,transfer);
  const {row,guest} = control;
  const {placement,result,scene} = row;
  const p = prepared(result);
  check(profile.scene === scene && profile.inputs === row.inputs && profile.cpus === row.cpus &&
    same(profile.siblings,row.siblings) && profile.browser === result.browser &&
    placement?.id === 'D' && placement.recipe === hash(profile) &&
    /^[0-9a-f]{64}$/.test(placement.build) && same(placement,transfer.row.placement) &&
    p.placement?.applied === true && p.placement.batch?.fragments === transfer.profile.bodies.length);
  verifyRoster(profile,transfer.profile.bodies,p.placement);
  for (const r of [P,H,transfer.row.result,result]) {
    compareGuest(guest,r.guest);
    const q = prepared(r), regions = r.guest.regions;
    const growth = q.codeBytes-p.codeBytes;
    check(r.browser === profile.browser && q.bytes === p.bytes+growth &&
      regions.bytes === q.codeBytes && regions.installed === q.modules && regions.mapped === q.entries &&
      ['invalid','declined','stale'].every(k => q[k] === 0) &&
      ['placement','planDigest','regionCompiler','modules','entries','total','compiled','deferred','refused']
        .every(k => same(p[k],q[k])));
    if (r === P || r === H)
      check(growth > 0 && q.dispatchExit.added === growth && q.gather.mode === 'control' && q.gather.added === 0);
    else check(q.dispatchExit === undefined && q.gather === undefined);
  }
  return {scene,...classify(P,H,transfer.profile.bodies,control.profile.bodies,guest.thread.all.cpuMs)};
}

// Require a complete independent witness to each selected group, even for
// owners outside the sampled top 100. Keep the assembler's original order.
function registerGroup(group,roster,read) {
  check(group.count <= 24);
  const members = roster.filter(r => r.group === group);
  const digests = new Set(members.map(r => r.sample?.digest).filter(d => d !== undefined));
  const [digest] = digests;
  check(digests.size === 1 && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
  const module = read(digest);
  const entries = members.flatMap(m => m.body.entries).sort((a,b) => a-b);
  check(module.inner+2 === group.first && module.bodies.size === members.length+3 &&
    same(Array.from(module.entries),entries));
  return members.map(({entry,body},i) => {
    const index = group.first+i;
    check(body.ops && module.names.get(index) === body.name &&
      module.bodies.get(index)?.code.length === body.bytes);
    return entry;
  });
}

// Private selector for the already validated P/H and transfer windows.
// Both final links must lead their chain in H, with no alternate outcomes
// in either window. Never substitute a colder path to meet placement limits.
export function selectRegisterRuns(bodies,samples,P,H,read) {
  const {roster,owners} = ownership(bodies,samples);
  const training = new Map(P.map(r => [r[0],r])), hits = new Map(H.map(r => [r[0],r]));
  const candidates = [];
  for (const start of roster) {
    const chain = wordChain(start,owners);
    if (!chain || chain.parts.length < 3) continue;
    const {parts,direction} = chain;
    const [a,b,tail] = parts.slice(-3);
    if (a.body.ops.length !== 1 || b.body.ops.length !== 1 || tail.body.ops.length !== 4) continue;
    const prior = Math.max(0,...parts.slice(0,-3).map(p => hits.get(p.entry)?.[3] ?? 0));
    const exact = (source,target) => {
      const h = hits.get(source.entry);
      if (!h || h[3] < 1_000_000 || h[3] <= prior || h[3] !== h[1] || h[6] !== 0) return false;
      const [,n,x,nx,y,ny] = training.get(source.entry);
      return n >= 100_000 && (x === target.entry && nx === n || y === target.entry && ny === n);
    };
    if (exact(a,b) && exact(b,tail))
      candidates.push({a,b,tail,stores:direction === 'store'});
  }
  const store = candidates.find(c => c.stores), load = candidates.find(c => !c.stores);
  check(candidates.length === 2 && store && load);
  const prefix = store.a.group, terminal = store.tail.group;
  check(prefix !== terminal);
  const chains = [store,load].map(({a,b,tail,stores}) => {
    check(a.group === prefix && b.group === prefix && tail.group === terminal);
    return {entries:[a.entry,b.entry,tail.entry],stores};
  });
  return {chains,groups:[prefix,terminal].map(g => registerGroup(g,roster,read))};
}

async function screen(out,reference,profiles,select,only) {
  const manifest = () => readFileSync(join(out,'suite.json'));
  const before = manifest();
  // In check mode the runner verifies both closed ledgers and their audit
  // and never starts a replay. Read the private rows under the same hashes.
  const {probes} = await gatherStudy(out,reference,undefined,'all',false,undefined,'dispatch');
  const study = ledger(out,undefined,gatherSchedule);
  check(before.equals(manifest()) && study.identity.design === 'dispatch');
  let builds;
  return Object.keys(probes).filter(s => !only || s === only).sort().map(scene => {
    const [P,H] = study.trials.flatMap((t,i) => t.scene === scene && t.pass === 0 ? [study.prior[i]] : []);
    const control = load(profiles,'browser',scene), transfer = load(profiles,'transfer',scene);
    const current = [control.row.build,transfer.row.build,control.row.placement?.build];
    builds ??= current;
    check(same(builds,current));
    const result = dispatchCosts(study.profiles[scene],P,H,control,transfer);
    check(result.all.hits === probes[scene].H.hits);
    select?.(scene,control,transfer,P,H);
    return result;
  });
}

// This recipe contains private entry labels. Never print it or include
// it in public reports. Reuse the exact captures verified by the screen.
export async function registerRunRecipe(out,reference,profiles,scene) {
  try {
    check(typeof scene === 'string' && /^[A-E]$/.test(scene));
    let recipe;
    await screen(out,reference,profiles,(id,control,transfer,P,H) => {
      if (scene !== id) return;
      check(!recipe);
      recipe = selectRegisterRuns(transfer.profile.bodies,control.profile.bodies,
        P.rustDispatch,H.rustDispatch,digest => {
          const bytes = readFileSync(join(control.folder,digest+'.wasm'));
          check(createHash('sha256').update(bytes).digest('hex') === digest);
          return readRegion(bytes);
        });
    },scene);
    if (recipe) return recipe;
  } catch {
    // Underlying file and parser errors can contain private details.
  }
  throw Error('Could not verify register run recipe');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw Error('Invalid arguments');
    console.log(JSON.stringify(await screen(...process.argv.slice(2))));
  } catch {
    console.error('Dispatch screen failed. Expected DISPATCH_DIR REFERENCE PLACED_D_DIR');
    process.exitCode = 1;
  }
}
