// SPDX-License-Identifier: GPL-2.0-or-later
// Compare placement alone, then scalar and SIMD transfers through the
// same public entries. Neither probe contributes a clock to the study.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';
import {registerArms as modes} from './register-routes.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = n => typeof n === 'string' && /^[a-f0-9]{64}$/.test(n);
function check(ok,stage) {
  if (!ok) throw Error('Invalid register run evidence at '+stage);
}

function counters(row) {
  const runs = row.rustRuns;
  check(Array.isArray(runs) && runs.length === 8 && Object.keys(runs).length === 8 &&
    Array.from(runs).every(count) && count(row.rustHits) &&
    row.rustHits === runs.reduce((n,v) => n+v,0),'counters');
  // A successful r27 admission bypasses r28. Require independent
  // successful starts at both public entries in each direction.
  check([0,2,4,6].every(i => runs[i] > 0),'admission coverage');
  return Array.from(runs);
}

// One extra u32 heap relocation per prefix. Allow a small additional
// budget for LEB growth in body lengths, shifted hints and section sizes.
// The joint control can arrive after either timed insertion.
function checkSizes(sizes,id,{added,markers,changed},code) {
  const high = code-added-markers-4*changed;
  const low = high-(changed ? 4*changed+3 : 0);
  const current = {added,code,low,high};
  check(high > 0 && (!sizes.has(id) || same(current,sizes.get(id))),'installed size');
  // Each allowed interval must intersect the others. B has no slack.
  for (const prior of sizes.values()) {
    check(low <= prior.high && high >= prior.low,'joint framing');
  }
  if (id === 'C' || id === 'D') {
    const probe = sizes.get(id === 'C' ? 'P' : 'H');
    check(added === probe.added && probe.high >= high,'marked prefix');
  }
  sizes.set(id,current);
}

export function registerRunEvidence({config}) {
  const {regions:base,planDigest} = config.weighted;
  const sizes = new Map();
  let first, lanes;
  return ({id,pass},row) => {
    const probe = id === 'P' || id === 'H', separate = id === 'A';
    const changed = separate || id === 'B' ? 0 : 4;
    const {guest:{regions},preparation:{prepared:p}} = row;
    const {registerRun:run,placement} = p;
    checkCompiler(p.regionCompiler);
    check(config.combined && typeof id === 'string' && Object.hasOwn(modes,id) &&
      Number.isFinite(p.registerSetupMs) && p.registerSetupMs >= 0 &&
      count(pass) && probe === (pass === 0) && run?.mode === modes[id] &&
      Object.keys(run).length === 6 && run.changed === changed && digest(run.source) &&
      (separate ? run.emission === null : digest(run.emission)) &&
      count(run.added) && (changed ? run.added > 0 && run.added <= changed*4096 : !run.added) &&
      count(run.markers) && (probe ? run.markers >= 26*changed && run.markers <= 42*changed &&
        run.markers%2 === 0 : run.markers === 0),'binding');
    // The queue's non-code charge depends only on the counts of entries,
    // ranges and members. A join preserves each of those three counts.
    const merged = separate ? 0 : 1;
    check(digest(p.planDigest) && (p.planDigest === planDigest) === separate &&
      ['modules','total','compiled'].every(k => p[k] > 0 && p[k] === base[k]-merged) &&
      ['entries','refused','deferred'].every(k => p[k] === base[k]) &&
      count(p.codeBytes) && count(p.bytes) && (!separate || p.codeBytes === base.codeBytes) &&
      p.bytes-p.codeBytes === base.bytes-base.codeBytes && regions.bytes === p.codeBytes &&
      regions.installed === p.modules && regions.mapped === p.entries &&
      ['declined','invalid','stale'].every(k => p[k] === 0) &&
      ['rust','rustSource','blockInputs','blockSelection','call','study','outline','chainStub',
        'insertion','dispatchExit','gather'].every(k => !(k in p)),'installation');
    const {proof,applied,batch,plan} = placement;
    const {tables,...original} = proof;
    const inputs = {original,applied,batch,plan,source:run.source};
    check(batch?.fragments === proof.claimed && (!first || (same(inputs,first.inputs) &&
      (separate || p.planDigest === first.queue))),'identity');
    const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
    if (probe) {
      check(!sizes.has('H') && id === (first ? 'H' : 'P') && diagnostics.length === 2 &&
        diagnostics.includes('rustHits') && diagnostics.includes('rustRuns'),'probe order or channels');
      // Normalize only the queue and installation differences checked
      // above. Audit both the original proof and the cumulative lowering.
      verifyPlacement({...config,apply:true},{...placement,planDigest},base);
      const result = counters(row);
      check(id !== 'H' || run.emission !== first.emission,'distinct emission');
      checkSizes(sizes,id,run,p.codeBytes);
      if (id === 'H') lanes = run.emission;
      first ??= {inputs:structuredClone(inputs),emission:run.emission,queue:p.planDigest};
      return result;
    }
    check(sizes.has('H') && !diagnostics.length && !('tables' in proof) &&
      !('audit' in placement) && !('outputTables' in placement),'timing receipt');
    if (!separate) {
      check(run.emission === (id === 'D' ? lanes : first.emission),'matched emission');
      checkSizes(sizes,id,run,p.codeBytes);
    }
  };
}
