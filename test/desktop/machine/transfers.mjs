// SPDX-License-Identifier: GPL-2.0-or-later
// Compare untouched, whole-owner CPU samples with a separate diagnostic
// window. Transfer frequencies never allocate CPU to individual paths.
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {checkCompiler} from '../../rust-regions/gameplay.mjs';
import {linkedTarget} from './branch-recipe.mjs';
import {load} from './compare.mjs';
import {browserWeights} from './weights.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const word = n => count(n) && n <= 0xffffffff;
const aligned = pc => word(pc) && pc % 4 === 0;
const group = b => b?.name.slice(0,9);
const direct = () => ({sites:0, invoked:0, budget:0, capped:0, outer:0, nested:0, chained:0,
  refused:0, propagated:0, mismatched:0, resumed:0, redispatched:0});
const cohort = () => ({owners:0, sampled:0, percent:0, direct:0, indirect:0});

function add(a, b) {
  if (!count(a) || !count(b) || !count(a+b)) throw Error('Invalid transfer counter');
  return a+b;
}

// Only the public entry list is unique. Two different analyzer blocks can
// contain the same terminal instruction. Validate each occurrence in order.
function checkSource({ops, lengths, entries}, words) {
  if (ops === null && lengths === undefined) return null;
  if (!Array.isArray(ops) || !Array.isArray(lengths) || lengths.length !== entries.length)
    throw Error('Missing transfer analyzer evidence');
  const ends = [];
  let at = 0;
  for (const [i,n] of lengths.entries()) {
    if (!count(n) || !n || n > 264) throw Error('Invalid transfer block length');
    for (let j = 0; j < n; ++j) {
      const op = ops[at++];
      if (!Array.isArray(op) || op.length !== 2) throw Error('Invalid transfer operation');
      const [pc,w] = op, primary = w >>> 26;
      const branch = primary === 16 || primary === 18 ||
        (primary === 19 && [16,528].includes(w >>> 1 & 1023));
      if (!aligned(pc) || pc !== entries[i]+4*j || !word(w) ||
          (branch && j+1 < n) || (words.has(pc) && words.get(pc) !== w))
        throw Error('Inconsistent transfer source');
      words.set(pc,w);
    }
    ends.push(ops[at-1]);
  }
  if (at !== ops.length) throw Error('Trailing transfer source');
  return ends;
}

function roster(bodies, all, prepared, totalMs) {
  const owners = new Map(), names = new Set(), modules = new Map(), sampled = new Map();
  for (const b of all) {
    const {name, entries, bytes, skipped, sites} = b;
    if (typeof name !== 'string' || !/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) || names.has(name) ||
        !Array.isArray(entries) || !entries.length || entries.length > 64 ||
        parseInt(name.slice(-8),16) !== entries[0] || !count(bytes) || !bytes ||
        !Array.isArray(sites) || !count(skipped) || (skipped && sites.length))
      throw Error('Invalid transfer owner');
    names.add(name);
    for (const pc of entries) {
      if (!aligned(pc) || owners.has(pc)) throw Error('Ambiguous transfer entry');
      owners.set(pc,b);
      modules.set(group(b),Math.min(modules.get(group(b)) ?? Infinity,pc));
    }
  }
  for (const [name,first] of modules)
    if (parseInt(name.slice(1),16) !== first) throw Error('Incorrect transfer group');
  if (modules.size !== prepared.modules || modules.size !== prepared.rust.modules ||
      owners.size !== prepared.entries) throw Error('Incomplete transfer roster');

  let ms = 0;
  for (const [i,b] of bodies.entries()) {
    const other = all[b.id];
    if (!count(b.id) || !other || other.name !== b.name || sampled.has(other) ||
        b.entry !== other.entries[0] || !same(b.entries,other.entries) ||
        b.wasmBytes !== other.bytes || !same(b.ops,other.ops) || !Number.isFinite(b.ms) || b.ms < 0)
      throw Error('Changed sampled transfer owner');
    ms += b.ms;
    sampled.set(other,{rank:i+1,percent:100*b.ms/totalMs});
  }
  if (!Number.isFinite(totalMs) || totalMs <= 0 || ms > totalMs + 0.001 || !sampled.size)
    throw Error('Invalid transfer CPU total');
  return {owners,sampled};
}

function checkDirect(s, op, local, totals, drift) {
  if (s.local !== local || !aligned(s.target) || !aligned(s.lr) ||
      (op && (linkedTarget(op[1],op[0]) !== s.target || s.lr !== (op[0]+4 >>> 0))))
    throw Error('Incorrect linked transfer');
  for (const key of Object.keys(totals))
    totals[key] = add(totals[key],key === 'sites' ? 1 : s[key]);
  if (s.invoked !== add(s.outer,s.nested) || (local && (s.chained || s.refused)))
    throw Error('Inconsistent transfer invocation');
  const completed = add(add(s.propagated,s.mismatched),s.resumed);
  drift.status += Math.abs(s.invoked-completed);
  drift.stub += Math.abs((local ? 0 : s.invoked)-add(s.chained,s.refused));
  drift.redispatch += Math.max(0,s.redispatched-s.resumed);
  // Sequential counter snapshots may straddle calls. Sum absolute errors
  // per site, so opposite discrepancies cannot cancel one another.
  drift.total = drift.status+drift.stub+drift.redispatch;
  if (drift.total > 128) throw Error('Excess transfer snapshot drift');
}

// The two keys are pinned for the lifetime of the replay. A key may have
// been populated during warmup even if its measured count is zero.
function checkIndirect(s, op) {
  const {first,second,other,target1,target2} = s;
  if ((target1 !== null && !aligned(target1)) ||
      (target2 !== null && (!aligned(target2) || target1 === null || target2 === target1)) ||
      (first && target1 === null) || ((second || other) && target2 === null))
    throw Error('Inconsistent indirect slots');
  const kind = !op ? 'unknown' : op[1] === 0x4e800021 ? 'blrl' :
    op[1] === 0x4e800421 ? 'bctrl' : null;
  if (!kind) throw Error('Unverified linked register branch');
  const visits = add(add(first,second),other);
  const target = second > first ? target2 : target1;
  return {kind,visits,target,dominant:Math.max(first,second)};
}

function describe(sampled, owner) {
  return sampled.get(owner) ?? {rank:null,percent:null};
}

export function checkTransfers(bodies, totalMs, profile, prepared, hits) {
  const receipt = prepared?.rust, all = profile?.bodies;
  if (profile?.version !== 1 || receipt?.pass !== 'transfer' || receipt.mode !== 'hits' ||
      !Array.isArray(all) || all.length !== receipt.bodies || !count(hits) || !hits)
    throw Error('Missing transfer evidence');
  const {owners,sampled} = roster(bodies,all,prepared,totalMs);
  const verified = cohort(), unknown = cohort(), local = direct(), external = direct();
  const drift = {status:0,stub:0,redispatch:0,total:0};
  const indirect = {sites:0,budget:0,visits:0,blrl:0,bctrl:0,unknown:0,other:0};
  // Minimum 100k observed transfers and 99% to a single tracked key.
  // Untracked destinations cannot be split, even if "other" is large.
  // Short means a single-entry body of <=8 words ending in plain blr.
  const predictable = {owners:0,percent:0,sites:0,visits:0,dominant:0,shortBlr:0,singleBlr:0};
  const words = new Map(), callers = [], calls = [], candidates = [];
  let skipped = 0, transfers = 0;
  for (const b of all) {
    const ends = checkSource(b,words);
    const source = describe(sampled,b);
    const coverage = ends ? verified : unknown;
    ++coverage.owners;
    coverage.sampled += Number(sampled.has(b));
    coverage.percent += source.percent ?? 0;
    skipped = add(skipped,b.skipped);
    const caller = {...source,verified:!!ends,direct:0,nested:0,mismatched:0,indirect:0};
    let previous = -1, selected = false;
    for (const s of b.sites) {
      const i = b.entries.indexOf(s.pc);
      if (i <= previous) throw Error('Unordered transfer labels');
      previous = i;
      const op = ends?.[i];
      if (s.kind === 'direct') {
        const target = owners.get(s.target), inside = group(b) === group(target);
        checkDirect(s,op,inside,inside ? local : external,drift);
        caller.direct = add(caller.direct,s.invoked);
        caller.nested += s.nested;
        caller.mismatched += s.mismatched;
        if (s.invoked) calls.push({...source,targetRank:describe(sampled,target).rank,
          verified:!!op,local:inside,invoked:s.invoked,nested:s.nested,chained:s.chained,
          resumed:s.resumed,propagated:s.propagated,mismatched:s.mismatched});
      } else if (s.kind === 'indirect') {
        const {kind,visits,target,dominant} = checkIndirect(s,op);
        ++indirect.sites;
        indirect.budget = add(indirect.budget,s.budget);
        indirect.visits = add(indirect.visits,visits);
        indirect[kind] += visits;
        indirect.other += s.other;
        caller.indirect += visits;
        if (visits < 100000 || dominant < visits*0.99) continue;
        const to = owners.get(target);
        const length = to?.ops && to.entries.length === 1 &&
          to.ops.at(-1)[1] === 0x4e800020 ? to.ops.length : null;
        if (!selected) {
          ++predictable.owners;
          predictable.percent += source.percent ?? 0;
          selected = true;
        }
        ++predictable.sites;
        predictable.visits += visits;
        predictable.dominant += dominant;
        if (length && length <= 8) predictable.shortBlr += dominant;
        if (length === 1) predictable.singleBlr += dominant;
        candidates.push({...source,kind,visits,dominant,targetRank:describe(sampled,to).rank,
          targetVerified:!!to?.ops,local:group(b) === group(to),blrLength:length});
      } else throw Error('Unknown transfer site');
    }
    const n = add(caller.direct,caller.indirect);
    transfers = add(transfers,n);
    coverage.direct += caller.direct;
    coverage.indirect += caller.indirect;
    if (n) callers.push({...caller,transfers:n});
  }
  if (skipped !== receipt.skipped || local.sites+external.sites+skipped !== receipt.calls ||
      local.sites+external.sites+indirect.sites !== receipt.sites || transfers !== hits)
    throw Error('Unaccounted transfer counters');
  const top = (rows,key) => rows.sort((a,b) => b[key]-a[key]).slice(0,8);
  return {transfers,skipped,drift,verified,unknown,local,external,indirect,predictable,
    byCpu:top(callers.filter(c => c.rank),'percent'),byTransfers:top(callers,'transfers'),
    directSites:top(calls,'invoked'),indirectSites:top(candidates,'dominant')};
}

export function studyTransfers(control, probe) {
  const {row,profile,guest} = control, other = probe.row;
  const a = row.result.preparation.prepared, b = other.result.preparation.prepared;
  if (row.host !== 'browser' || other.host !== 'transfer' || row.scene !== other.scene ||
      !/^[A-E]$/.test(row.scene) || row.inputs !== other.inputs || row.cpus !== other.cpus ||
      !same(row.siblings,other.siblings) || row.result.browser !== other.result.browser ||
      !/^[0-9a-f]{64}$/.test(a.planDigest) || !(a.codeBytes < b.codeBytes) ||
      ['planDigest','entries','total','compiled','modules','deferred'].some(k => a[k] !== b[k]))
    throw Error('Different transfer plan or replay');
  checkCompiler(a.regionCompiler);
  checkCompiler(b.regionCompiler);
  compareGuest(guest,probe.guest);
  browserWeights(profile,guest.thread);
  return {scene:row.scene,...checkTransfers(profile.bodies,guest.thread.all.cpuMs,
    probe.profile,b,other.result.rustHits)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [browser,transfers,scene] = process.argv.slice(2);
  if (process.argv.length !== 5 || !/^[A-E]$/.test(scene))
    throw Error('Expected BROWSER_DIR TRANSFER_DIR SCENE');
  console.log(JSON.stringify(studyTransfers(load(browser,'browser',scene),
    load(transfers,'transfer',scene))));
}
