// SPDX-License-Identifier: GPL-2.0-or-later
// Extend the private placement ledger with separate diagnostic launches.
// Reuse the ordinary machine recorder and its evidence readers. Never
// append a CPU profile or a marked run to the timing ledger.
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {build,checkCompiler} from '../../rust-regions/gameplay.mjs';
import {verifyPlacement} from '../../rust-regions/placement-match.mjs';
import {workerPath} from '../../rust-regions/routes.mjs';
import {regionProfile} from '../region-profile.mjs';
import {checkModules,load} from './compare.mjs';
import {localReturns,placementCosts} from './placement-costs.mjs';
import {placementExits} from './placement-exits.mjs';
import {placementCaptureBuild,record} from './record.mjs';
import {studyTransfers} from './transfers.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const signature = () => hash(JSON.stringify([build('placement'),placementCaptureBuild()]));
const check = (ok,stage) => { if (!ok) throw Error('Placement capture failed at '+stage); };
const arms = ['A','B','D'];
const each = fn => Object.fromEntries(arms.map(id => [id,fn(id)]));

// Both links must agree before counter insertion. Code growth and
// only code growth is expected in the separate marked assembly.
export function verifyCapture(config,id,host,prepared,regions) {
  const marked = host === 'transfer';
  const expected = id === 'A' ? config.control : config.weighted;
  const growth = prepared.codeBytes-expected.regions.codeBytes;
  check(arms.includes(id) && (host === 'browser' || marked) &&
    (id === 'D') === !!config.combined && (id !== 'A') === config.apply &&
    (marked ? prepared.rust?.pass === 'transfer' && prepared.rust.mode === 'hits' &&
      prepared.rust.modules === prepared.modules && Number.isSafeInteger(prepared.rust.sites) &&
      prepared.rust.sites > 0 : prepared.rust === undefined),'mode');
  // Each budget marker emits at least one i64 increment. Each shared
  // stub has two. Even single-byte displacements cost 13 bytes per hit.
  const minimum = marked ? 13*(2*prepared.modules+prepared.rust.sites) : 0;
  check(Number.isSafeInteger(growth) && (marked ? growth >= minimum : growth === 0) &&
    prepared.bytes === expected.regions.bytes+growth &&
    regions.installed === prepared.modules && regions.mapped === prepared.entries &&
    regions.bytes === prepared.codeBytes &&
    ['invalid','declined','stale'].every(k => prepared[k] === 0),'installation');
  const observed = {...prepared.placement,planDigest:prepared.planDigest};
  return verifyPlacement(config,observed,{...prepared,
    codeBytes:prepared.codeBytes-growth,bytes:prepared.bytes-growth});
}

// Reconcile even unsampled owners. Original modules may be numbered in
// a different order. The two changed arms must also reproduce the exact
// training transfers charged to the proposal, including continuations.
export function verifyRoster({owners,edges},bodies,{applied,proof,batch,audit}) {
  check(bodies.length === owners.length && bodies.length === proof.claimed,'roster size');
  const training = new Map(owners.map(o => [o.entry,o]));
  const groups = new Map(), homes = new Map(), reverse = new Map();
  let bytes = 0;
  for (const b of bodies) {
    const primary = b.entries[0], o = training.get(primary), group = b.name.slice(0,9);
    check(o && !groups.has(primary) && same(o.entries,b.entries),'owner');
    groups.set(primary,group);
    if (!applied) {
      check((!homes.has(o.group) || homes.get(o.group) === group) &&
        (!reverse.has(group) || reverse.get(group) === o.group),'original groups');
      homes.set(o.group,group);
      reverse.set(group,o.group);
    }
    bytes += b.bytes;
  }
  // Only the input receipt can include a fully dropped fragment.
  if (batch || proof.fragments === proof.claimed)
    check(bytes === (batch ? batch.outputBytes : proof.bytes),'owner bytes');
  else check(bytes < proof.bytes,'dropped owner bytes');
  if (!applied) return;
  const totals = {gained:0,lost:0,indirectGained:0,indirectLost:0};
  for (const {from,to,kind,transfers} of edges) {
    const before = training.get(from).group === training.get(to).group;
    const after = groups.get(from) === groups.get(to);
    if (before === after) continue;
    const field = kind === 'direct' ? after ? 'gained' : 'lost' :
      after ? 'indirectGained' : 'indirectLost';
    totals[field] += transfers;
  }
  check(Object.keys(totals).every(k => totals[k] === audit[k]),'grouped transfers');
}

export function verifyRow(reference,id,source,stamp) {
  const {study,config,grouped} = reference;
  const {row,guest} = source;
  const {scene,result,placement} = row;
  const profile = study.profiles[scene];
  check(placement?.id === id && placement.recipe === config.profileDigest &&
    placement.build === stamp && /^[a-f0-9]{64}$/.test(stamp) &&
    row.inputs === profile.inputs && row.cpus === profile.cpus &&
    same(row.siblings,profile.siblings) && result.browser === profile.browser,'identity');
  const matches = study.trials.flatMap((t,i) => t.scene === scene && t.id === id ? [i] : []);
  check(matches.length === 2,'launch orders');
  for (const index of matches) compareGuest(study.prior[index].guest,guest);
  const p = result.preparation.prepared;
  checkCompiler(p.regionCompiler);
  if (row.host === 'transfer') verifyRoster(profile,source.profile.bodies,p.placement);
  return verifyCapture({...config,apply:id !== 'A',combined:id === 'D',
    weighted:id === 'D' ? config.weighted : grouped},id,row.host,p,guest.regions);
}

function recovery(sample,probe,id) {
  const owners = probe.profile.bodies;
  const recovered = {owners:0,direct:0,indirect:0,directCalls:0,redispatches:0,percent:0};
  for (const b of owners) {
    if (b.recovered === undefined) continue;
    check(id === 'D' && b.recovered === true && b.sites.length > 0 && !b.skipped,'recovered exits');
    ++recovered.owners;
    for (const s of b.sites) {
      if (s.kind === 'direct') {
        ++recovered.direct;
        recovered.directCalls += s.invoked;
      } else {
        ++recovered.indirect;
        recovered.redispatches += s.first+s.second+s.other;
      }
    }
  }
  const total = sample.guest.thread.all.cpuMs;
  for (const b of sample.profile.bodies)
    if (owners[b.id].recovered) recovered.percent += 100*b.ms/total;
  return recovered;
}

function analyze(scene,sources,view,select) {
  const cpu = {}, recovered = {};
  const inputs = each(id => {
    const {browser,transfer} = sources[id];
    const observed = studyTransfers(browser,transfer);
    checkModules(browser);
    const {thread} = browser.guest;
    const stats = regionProfile(thread);
    const {regionControl,chain} = stats.percent;
    cpu[id] = {...stats,controlAndChain:regionControl+chain,
      unmappedPercent:100*browser.profile.unmappedMs/stats.cpuMs};
    const breakdown = placementExits(thread,transfer,observed);
    if (breakdown) cpu[id].breakdown = breakdown;
    recovered[id] = recovery(browser,transfer,id);
    return {bodies:browser.profile.bodies,totalMs:stats.cpuMs,profile:transfer.profile,
      prepared:transfer.row.result.preparation.prepared,hits:transfer.row.result.rustHits};
  });
  check(arms.every(id => !!cpu[id].breakdown === !!cpu.A.breakdown),'mixed exit profiles');
  if (view === 'returns') {
    const {inputs:identity,cpus,siblings} = sources.D.transfer.row;
    const emit = select && (rows => select(rows,{scene,inputs:identity,cpus,siblings}));
    return {scene,returns:localReturns(inputs,emit)};
  }
  return {scene,cpu,recovered,...placementCosts(inputs)};
}

// Keep complete pairs on a shared diagnostic build. A read-only review
// can replay historic results. Recording more requires today's exact
// diagnostic signature, including the census and the profiled worker.
export async function recordPlacement(reference,name,scene,inputs,view = 'costs',select) {
  check(view === 'costs' || (view === 'returns' && inputs === undefined),'analysis view');
  check(typeof name === 'string' && /^[a-z0-9-]{1,50}$/.test(name) && /^[A-E]$/.test(scene),'arguments');
  const {study,config} = reference;
  const builds = {};
  let stamp, raw;
  const running = inputs !== undefined;
  if (running) {
    check(inputs && hash(readFileSync(workerPath)) === config.worker,'worker');
    stamp = signature();
  }
  const sources = each(() => ({}));
  // Start with the changed dispatcher so a failed probe is detected
  // early. Launch the untouched matching CPU observer separately.
  for (const id of ['D','B','A']) {
    const folder = name+'-'+id.toLowerCase();
    const dir = join('test-results',folder);
    let receipt;
    for (const host of ['transfer','browser']) {
      const existing = existsSync(join(dir,scene+'-'+host));
      if (running && !existing) {
        const observed = await record(host,folder,inputs,study.identity.cpus,scene,
          {id,path:study.profile(scene),recipe:config.profileDigest,build:stamp});
        check(stamp === signature(),'build');
        console.error(scene,id,host,JSON.stringify(observed));
      }
      const source = load(dir,host,scene);
      builds[host] ??= source.row.build;
      check(builds[host] === source.row.build,'host build');
      stamp ??= source.row.placement?.build;
      const proof = verifyRow(reference,id,source,stamp);
      raw ??= proof.proof;
      receipt ??= proof;
      check(same(raw,proof.proof) && same(receipt,proof),'matched link');
      sources[id][host] = source;
    }
  }
  return analyze(scene,sources,view,select);
}
